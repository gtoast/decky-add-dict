import asyncio
import json
import math
import os
import shutil
import ssl
import struct
import tarfile
import tempfile
import time
import urllib.request
import wave
from pathlib import Path
from typing import Any, Optional

import decky

SAMPLE_RATE = 16000
CHANNELS = 1
SAMPLE_WIDTH = 2  # 16-bit PCM (s16le)
CHUNK_MS = 80
CHUNK_BYTES = int(SAMPLE_RATE * (CHUNK_MS / 1000.0)) * SAMPLE_WIDTH

SHERPA_VERSION = "v2.0.4"
SHERPA_URL = (
    f"https://github.com/k2-fsa/sherpa-onnx/releases/download/{SHERPA_VERSION}/"
    f"sherpa-onnx-{SHERPA_VERSION}-linux-x64-shared-no-tts.tar.bz2"
)

MODELS: dict[str, dict[str, Any]] = {
    "moonshine-tiny-en": {
        "id": "moonshine-tiny-en",
        "name": "Moonshine Tiny EN (28 MB — Fastest)",
        "kind": "moonshine-v2",
        "size_mb": 28,
        "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-moonshine-tiny-en-quantized-2026-02-27.tar.bz2",
    },
    "moonshine-base-en": {
        "id": "moonshine-base-en",
        "name": "Moonshine Base EN (106 MB — Higher Accuracy)",
        "kind": "moonshine-v2",
        "size_mb": 106,
        "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-moonshine-base-en-quantized-2026-02-27.tar.bz2",
    },
    "parakeet-tdt-0.6b-v3": {
        "id": "parakeet-tdt-0.6b-v3",
        "name": "Parakeet v3 (465 MB — 25 European Languages)",
        "kind": "nemo-transducer",
        "size_mb": 465,
        "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2",
    },
}

DEFAULT_SETTINGS: dict[str, Any] = {
    "enabled": True,
    "mock_mode": False,
    "sound_cues": True,
    "auto_stop_silence": True,
    "silence_timeout_sec": 1.8,
    "strip_trailing_period": True,
    "match_game_names": True,
    "shortcut_button": "START",
    "active_model": "moonshine-tiny-en",
}


class Plugin:
    def __init__(self) -> None:
        self.settings: dict[str, Any] = dict(DEFAULT_SETTINGS)
        self.recording: bool = False
        self.record_proc: Optional[asyncio.subprocess.Process] = None
        self.record_task: Optional[asyncio.Task[None]] = None
        self.pcm_buffer = bytearray()
        self._cancel_requested: bool = False
        self._installing: bool = False

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    async def _main(self) -> None:
        decky.logger.info("Decky Add-Dict backend starting")
        self._load_settings()
        self._models_dir().mkdir(parents=True, exist_ok=True)
        self._engine_dir().mkdir(parents=True, exist_ok=True)
        self._ensure_chimes()
        decky.logger.info(
            "Decky Add-Dict ready | recorder=%s | player=%s | engine=%s | installed_models=%s",
            self._detect_recorder(),
            self._detect_player(),
            self._detect_sherpa_bin(),
            self._installed_models(),
        )

    async def _unload(self) -> None:
        decky.logger.info("Decky Add-Dict backend unloading")
        await self.cancel_dictation(emit=False)

    async def _uninstall(self) -> None:
        await self.cancel_dictation(emit=False)

    async def _safe_emit(self, event: str, *args: Any) -> None:
        try:
            await decky.emit(event, *args)
        except Exception:
            pass

    # ------------------------------------------------------------------
    # Paths & Settings (SteamOS + Bazzite safe — never hardcodes /home/deck)
    # ------------------------------------------------------------------

    def _settings_path(self) -> Path:
        return Path(decky.DECKY_PLUGIN_SETTINGS_DIR) / "settings.json"

    def _runtime_dir(self) -> Path:
        return Path(decky.DECKY_PLUGIN_RUNTIME_DIR)

    def _engine_dir(self) -> Path:
        return self._runtime_dir() / "engine"

    def _models_dir(self) -> Path:
        return self._runtime_dir() / "models"

    def _chimes_dir(self) -> Path:
        return self._runtime_dir() / "chimes"

    def _detect_player(self) -> Optional[str]:
        for cmd in ("pw-play", "paplay", "aplay"):
            if shutil.which(cmd):
                return cmd
        return None

    @staticmethod
    def _write_chime_wav(path: Path, notes: list[tuple[float, float, float]]) -> None:
        """Synthesizes a soft sine-wave chime WAV (freq_hz, duration_sec, volume 0..1)."""
        sr = 24000
        frames = bytearray()
        for freq, dur, vol in notes:
            n = int(sr * dur)
            attack = max(1, int(sr * 0.012))
            release = max(1, int(sr * 0.035))
            for i in range(n):
                env = 1.0
                if i < attack:
                    env = i / attack
                elif i > n - release:
                    env = max(0.0, (n - i) / release)
                sample = math.sin(2.0 * math.pi * freq * (i / sr)) * vol * env
                frames.extend(struct.pack("<h", int(max(-1.0, min(1.0, sample)) * 32767)))
        with wave.open(str(path), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(sr)
            wf.writeframes(bytes(frames))

    def _ensure_chimes(self) -> None:
        try:
            cdir = self._chimes_dir()
            cdir.mkdir(parents=True, exist_ok=True)
            # Crisp iOS-style rising two-tone ready chime (D5 -> A5)
            start_wav = cdir / "start.wav"
            if not start_wav.is_file():
                self._write_chime_wav(start_wav, [(587.33, 0.07, 0.28), (880.0, 0.11, 0.32)])
            # Soft falling stop chime (G5 -> C5)
            stop_wav = cdir / "stop.wav"
            if not stop_wav.is_file():
                self._write_chime_wav(stop_wav, [(783.99, 0.065, 0.24), (523.25, 0.095, 0.24)])
            # Short muted error tone
            err_wav = cdir / "error.wav"
            if not err_wav.is_file():
                self._write_chime_wav(err_wav, [(260.0, 0.14, 0.28)])
        except Exception as exc:
            decky.logger.warning("Could not generate chimes: %s", exc)

    async def _play_chime(self, kind: str) -> None:
        if not self.settings.get("sound_cues", True):
            return
        player = self._detect_player()
        wav_file = self._chimes_dir() / f"{kind}.wav"
        if not player or not wav_file.is_file():
            return
        try:
            await asyncio.create_subprocess_exec(
                player,
                str(wav_file),
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
                env=self._user_audio_env(),
            )
        except Exception:
            pass

    def _load_settings(self) -> None:
        path = self._settings_path()
        try:
            if path.exists():
                loaded = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    self.settings = {**DEFAULT_SETTINGS, **loaded}
                    if self.settings.get("shortcut_button") not in ("START", "L3", "OFF"):
                        self.settings["shortcut_button"] = "START"
        except Exception as exc:
            decky.logger.error("Failed to load settings: %s", exc)
            self.settings = dict(DEFAULT_SETTINGS)

    def _save_settings(self) -> None:
        path = self._settings_path()
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(self.settings, indent=2), encoding="utf-8")
        except Exception as exc:
            decky.logger.error("Failed to save settings: %s", exc)

    async def get_settings(self) -> dict[str, Any]:
        return dict(self.settings)

    async def update_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        for key, value in patch.items():
            if key in DEFAULT_SETTINGS:
                self.settings[key] = value
        self._save_settings()
        return dict(self.settings)

    # ------------------------------------------------------------------
    # Environment / Engine / Model Detection
    # ------------------------------------------------------------------

    def _user_audio_env(self) -> dict[str, str]:
        env = os.environ.copy()
        uid = os.environ.get("DECKY_USER_ID") or str(os.getuid())
        runtime_dir = env.get("XDG_RUNTIME_DIR") or f"/run/user/{uid}"
        env["XDG_RUNTIME_DIR"] = runtime_dir
        env.setdefault("DBUS_SESSION_BUS_ADDRESS", f"unix:path={runtime_dir}/bus")
        return env

    def _detect_recorder(self) -> Optional[str]:
        for cmd in ("pw-record", "parec", "arecord"):
            if shutil.which(cmd):
                return cmd
        return None

    def _detect_sherpa_bin(self) -> Optional[Path]:
        candidate = self._engine_dir() / "bin" / "sherpa-onnx-offline"
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return candidate
        return None

    def _model_dir(self, model_id: str) -> Path:
        return self._models_dir() / model_id

    def _is_model_installed(self, model_id: str) -> bool:
        spec = MODELS.get(model_id)
        if not spec:
            return False
        mdir = self._model_dir(model_id)
        if not mdir.is_dir():
            return False
        if spec["kind"] == "moonshine-v2":
            return (
                (mdir / "tokens.txt").is_file()
                and any(mdir.glob("encoder_model.*"))
                and any(mdir.glob("decoder_model_merged.*"))
            )
        if spec["kind"] == "nemo-transducer":
            return (
                (mdir / "tokens.txt").is_file()
                and any(mdir.glob("encoder*.onnx"))
                and any(mdir.glob("decoder*.onnx"))
                and any(mdir.glob("joiner*.onnx"))
            )
        return False

    def _installed_models(self) -> list[str]:
        return [mid for mid in MODELS if self._is_model_installed(mid)]

    async def get_status(self) -> dict[str, Any]:
        active_model = str(self.settings.get("active_model", "moonshine-tiny-en"))
        return {
            "recording": self.recording,
            "installing": self._installing,
            "recorder": self._detect_recorder(),
            "engine_installed": self._detect_sherpa_bin() is not None,
            "active_model": active_model,
            "active_model_installed": self._is_model_installed(active_model),
            "installed_models": self._installed_models(),
            "models": list(MODELS.values()),
            "user": os.environ.get("DECKY_USER", ""),
        }

    # ------------------------------------------------------------------
    # 1-Click Local STT Installer (sherpa-onnx + Moonshine / Parakeet)
    # ------------------------------------------------------------------

    async def install_stt(self, model_id: Optional[str] = None) -> dict[str, Any]:
        target_model = model_id or str(self.settings.get("active_model", "moonshine-tiny-en"))
        if target_model not in MODELS:
            return {"ok": False, "error": f"Unknown model: {target_model}"}
        if self._installing:
            return {"ok": False, "error": "Installation already in progress."}

        self._installing = True
        loop = asyncio.get_running_loop()

        def emit_progress(stage: str, percent: int, detail: str) -> None:
            asyncio.run_coroutine_threadsafe(
                self._safe_emit(
                    "dictation_setup_progress",
                    {"busy": True, "stage": stage, "percent": percent, "detail": detail},
                ),
                loop,
            )

        try:
            if not self._detect_sherpa_bin():
                await asyncio.to_thread(self._download_and_extract_engine, emit_progress)

            if not self._is_model_installed(target_model):
                await asyncio.to_thread(
                    self._download_and_extract_model, target_model, emit_progress
                )

            self.settings["active_model"] = target_model
            self.settings["mock_mode"] = False
            self._save_settings()

            await self._safe_emit(
                "dictation_setup_progress",
                {"busy": False, "stage": "done", "percent": 100, "detail": "Local STT ready!"},
            )
            decky.logger.info("Installed local STT model: %s", target_model)
            return {"ok": True, "model": target_model}
        except Exception as exc:
            decky.logger.error("STT installation failed: %s", exc)
            await self._safe_emit(
                "dictation_setup_progress",
                {"busy": False, "stage": "error", "percent": 0, "detail": str(exc)},
            )
            return {"ok": False, "error": str(exc)}
        finally:
            self._installing = False

    async def delete_model(self, model_id: str) -> dict[str, Any]:
        if model_id not in MODELS:
            return {"ok": False, "error": f"Unknown model: {model_id}"}
        if self._installing or self.recording:
            return {"ok": False, "error": "Cannot delete a model while busy."}
        mdir = self._model_dir(model_id)
        try:
            if mdir.exists():
                shutil.rmtree(mdir)
            decky.logger.info("Deleted local STT model: %s", model_id)
            return {"ok": True, "deleted": model_id}
        except Exception as exc:
            decky.logger.error("Failed to delete model %s: %s", model_id, exc)
            return {"ok": False, "error": str(exc)}

    @staticmethod
    def _ssl_context() -> ssl.SSLContext:
        # Decky's bundled Python often lacks a configured OpenSSL default CA path.
        # Point directly at the host OS trust store (SteamOS/Arch & Bazzite/Fedora).
        for ca_path in (
            "/etc/ssl/certs/ca-certificates.crt",
            "/etc/pki/tls/certs/ca-bundle.crt",
            "/etc/ssl/ca-bundle.pem",
        ):
            if os.path.isfile(ca_path):
                return ssl.create_default_context(cafile=ca_path)
        return ssl.create_default_context()

    def _download_file(self, url: str, dest: Path, label: str, progress_cb: Any) -> None:
        req = urllib.request.Request(url, headers={"User-Agent": "DeckyAddDict/2026.12.21"})
        with urllib.request.urlopen(req, timeout=60, context=self._ssl_context()) as resp, open(dest, "wb") as out:
            total = int(resp.headers.get("Content-Length") or 0)
            downloaded = 0
            last_pct = -1
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                out.write(chunk)
                downloaded += len(chunk)
                if total > 0:
                    pct = min(99, int((downloaded * 100) / total))
                    if pct != last_pct and (pct % 5 == 0 or pct == 99):
                        last_pct = pct
                        mb_done = downloaded / (1024 * 1024)
                        mb_tot = total / (1024 * 1024)
                        progress_cb("downloading", pct, f"{label}: {mb_done:.1f} / {mb_tot:.1f} MB")

    def _download_and_extract_engine(self, progress_cb: Any) -> None:
        progress_cb("downloading", 0, f"Downloading sherpa-onnx {SHERPA_VERSION}...")
        engine_dir = self._engine_dir()
        bin_dir = engine_dir / "bin"
        lib_dir = engine_dir / "lib"
        bin_dir.mkdir(parents=True, exist_ok=True)
        lib_dir.mkdir(parents=True, exist_ok=True)

        with tempfile.NamedTemporaryFile(suffix=".tar.bz2", delete=False) as tmp:
            archive_path = Path(tmp.name)

        try:
            self._download_file(SHERPA_URL, archive_path, "Engine", progress_cb)
            progress_cb("extracting", 99, "Extracting sherpa-onnx runtime...")
            with tarfile.open(archive_path, "r:bz2") as tf:
                for member in tf.getmembers():
                    parts = Path(member.name).parts
                    if len(parts) < 3:
                        continue
                    sub_dir, filename = parts[1], parts[2]
                    if sub_dir == "bin" and filename == "sherpa-onnx-offline":
                        target = bin_dir / filename
                        src = tf.extractfile(member)
                        if src:
                            with open(target, "wb") as f:
                                shutil.copyfileobj(src, f)
                            target.chmod(0o755)
                    elif sub_dir == "lib" and len(parts) == 3:
                        target = lib_dir / filename
                        if member.issym():
                            if target.exists() or target.is_symlink():
                                target.unlink()
                            os.symlink(member.linkname, target)
                        elif member.isfile():
                            src = tf.extractfile(member)
                            if src:
                                with open(target, "wb") as f:
                                    shutil.copyfileobj(src, f)
                                target.chmod(0o755)
        finally:
            archive_path.unlink(missing_ok=True)

    def _download_and_extract_model(self, model_id: str, progress_cb: Any) -> None:
        spec = MODELS[model_id]
        progress_cb("downloading", 0, f"Downloading {spec['name']}...")
        target_dir = self._model_dir(model_id)
        if target_dir.exists():
            shutil.rmtree(target_dir)
        target_dir.mkdir(parents=True, exist_ok=True)

        with tempfile.NamedTemporaryFile(suffix=".tar.bz2", delete=False) as tmp:
            archive_path = Path(tmp.name)

        try:
            self._download_file(spec["url"], archive_path, model_id, progress_cb)
            progress_cb("extracting", 99, f"Extracting {model_id}...")
            with tarfile.open(archive_path, "r:bz2") as tf:
                for member in tf.getmembers():
                    if not member.isfile():
                        continue
                    parts = Path(member.name).parts
                    if len(parts) != 2:
                        continue  # Skip nested test_wavs/
                    filename = parts[1]
                    if filename.endswith((".ort", ".onnx", ".txt")):
                        src = tf.extractfile(member)
                        if src:
                            with open(target_dir / filename, "wb") as f:
                                shutil.copyfileobj(src, f)
        finally:
            archive_path.unlink(missing_ok=True)

    # ------------------------------------------------------------------
    # Dictation Control (called by frontend inline OSK key)
    # ------------------------------------------------------------------

    async def start_dictation(self) -> dict[str, Any]:
        if self.recording:
            return {"ok": True, "already_recording": True}

        recorder = self._detect_recorder()
        if not recorder and not self.settings.get("mock_mode", False):
            return {
                "ok": False,
                "error": "No PipeWire/Pulse/ALSA recorder found (pw-record, parec, arecord).",
            }

        if not self.settings.get("mock_mode", False):
            active_model = str(self.settings.get("active_model", "moonshine-tiny-en"))
            if not self._detect_sherpa_bin() or not self._is_model_installed(active_model):
                return {
                    "ok": False,
                    "error": "Local STT model not installed yet. Open Decky Add-Dict in the Decky menu and click 'Download & Install'.",
                }

        self.recording = True
        self._cancel_requested = False
        self.pcm_buffer = bytearray()

        decky.logger.info(
            "Starting dictation (recorder=%s, mock=%s, model=%s)",
            recorder,
            self.settings.get("mock_mode"),
            self.settings.get("active_model"),
        )
        await self._safe_emit("dictation_state", "listening")
        self.record_task = asyncio.create_task(self._capture_loop(recorder))
        return {"ok": True, "recorder": recorder or "mock"}

    async def stop_dictation(self) -> dict[str, Any]:
        if not self.recording:
            return {"ok": True, "was_recording": False}

        decky.logger.info("Stopping dictation")
        self.recording = False
        await self._terminate_recorder()
        return {"ok": True, "was_recording": True}

    async def cancel_dictation(self, emit: bool = True) -> dict[str, Any]:
        self._cancel_requested = True
        self.recording = False
        await self._terminate_recorder()
        if self.record_task and not self.record_task.done():
            self.record_task.cancel()
            try:
                await self.record_task
            except asyncio.CancelledError:
                pass
        self.record_task = None
        if emit:
            await self._safe_emit("dictation_audio_level", 0.0)
            await self._safe_emit("dictation_state", "idle")
        return {"ok": True}

    async def _terminate_recorder(self) -> None:
        proc = self.record_proc
        self.record_proc = None
        if proc and proc.returncode is None:
            try:
                proc.terminate()
                await asyncio.wait_for(proc.wait(), timeout=1.0)
            except asyncio.TimeoutError:
                proc.kill()
            except ProcessLookupError:
                pass

    # ------------------------------------------------------------------
    # PipeWire Capture Loop + RMS Meter + Silence Auto-Stop
    # ------------------------------------------------------------------

    def _build_recorder_cmd(self, recorder: str) -> list[str]:
        if recorder == "pw-record":
            return [
                "pw-record",
                "--raw",
                "--format",
                "s16",
                "--rate",
                str(SAMPLE_RATE),
                "--channels",
                str(CHANNELS),
                "-",
            ]
        if recorder == "parec":
            return [
                "parec",
                "--format=s16le",
                f"--rate={SAMPLE_RATE}",
                f"--channels={CHANNELS}",
            ]
        return [
            "arecord",
            "-q",
            "-f",
            "S16_LE",
            "-r",
            str(SAMPLE_RATE),
            "-c",
            str(CHANNELS),
            "-t",
            "raw",
            "-",
        ]

    @staticmethod
    def _rms_level(pcm_chunk: bytes) -> float:
        sample_count = len(pcm_chunk) // 2
        if sample_count == 0:
            return 0.0
        samples = struct.unpack(f"<{sample_count}h", pcm_chunk[: sample_count * 2])
        mean_sq = sum(s * s for s in samples) / sample_count
        rms = math.sqrt(mean_sq) / 32768.0
        return min(1.0, rms * 6.5)

    async def _capture_loop(self, recorder: Optional[str]) -> None:
        start_time = time.monotonic()
        auto_stop = bool(self.settings.get("auto_stop_silence", True))
        silence_limit = float(self.settings.get("silence_timeout_sec", 1.8))
        max_duration = 30.0
        speech_detected = False
        last_voice_time = start_time

        try:
            if recorder:
                cmd = self._build_recorder_cmd(recorder)
                self.record_proc = await asyncio.create_subprocess_exec(
                    *cmd,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    env=self._user_audio_env(),
                )
                assert self.record_proc.stdout is not None
                # Announce mic is live and ready for speech
                await self._play_chime("start")

                while self.recording:
                    chunk = await self.record_proc.stdout.read(CHUNK_BYTES)
                    if not chunk:
                        break
                    self.pcm_buffer.extend(chunk)
                    level = self._rms_level(chunk)
                    await self._safe_emit("dictation_audio_level", round(level, 3))

                    now = time.monotonic()
                    if level > 0.12:
                        speech_detected = True
                        last_voice_time = now

                    if now - start_time >= max_duration:
                        self.recording = False
                        break
                    if auto_stop and speech_detected and (now - last_voice_time) >= silence_limit:
                        self.recording = False
                        break
            else:
                while self.recording and (time.monotonic() - start_time) < 2.2:
                    await self._safe_emit("dictation_audio_level", 0.45)
                    await asyncio.sleep(0.1)
                self.recording = False

            await self._terminate_recorder()
            await self._safe_emit("dictation_audio_level", 0.0)

            if self._cancel_requested:
                await self._safe_emit("dictation_state", "idle")
                return

            await self._play_chime("stop")
            await self._safe_emit("dictation_state", "processing")
            duration_sec = len(self.pcm_buffer) / (SAMPLE_RATE * SAMPLE_WIDTH)
            text = await self._transcribe(bytes(self.pcm_buffer), duration_sec)
            decky.logger.info("Transcription complete (%.2fs): %r", duration_sec, text)
            await self._safe_emit("dictation_result", text)
            await self._safe_emit("dictation_state", "idle")
        except asyncio.CancelledError:
            await self._terminate_recorder()
            await self._safe_emit("dictation_audio_level", 0.0)
            await self._safe_emit("dictation_state", "idle")
            raise
        except Exception as exc:
            decky.logger.error("Dictation capture/transcribe failed: %s", exc)
            await self._terminate_recorder()
            await self._safe_emit("dictation_audio_level", 0.0)
            await self._safe_emit("dictation_error", str(exc))
            await self._safe_emit("dictation_state", "error")
            await asyncio.sleep(1.0)
            await self._safe_emit("dictation_state", "idle")
        finally:
            self.recording = False

    # ------------------------------------------------------------------
    # Local Transcription via sherpa-onnx-offline (Moonshine / Parakeet)
    # ------------------------------------------------------------------

    def _build_sherpa_cmd(self, binary: Path, model_id: str, wav_path: Path) -> list[str]:
        spec = MODELS[model_id]
        mdir = self._model_dir(model_id)
        tokens = mdir / "tokens.txt"

        if spec["kind"] == "moonshine-v2":
            encoder = next(mdir.glob("encoder_model.*"))
            decoder = next(mdir.glob("decoder_model_merged.*"))
            return [
                str(binary),
                f"--moonshine-encoder={encoder}",
                f"--moonshine-merged-decoder={decoder}",
                f"--tokens={tokens}",
                "--num-threads=4",
                str(wav_path),
            ]

        if spec["kind"] == "nemo-transducer":
            encoder = next(mdir.glob("encoder*.onnx"))
            decoder = next(mdir.glob("decoder*.onnx"))
            joiner = next(mdir.glob("joiner*.onnx"))
            return [
                str(binary),
                f"--encoder={encoder}",
                f"--decoder={decoder}",
                f"--joiner={joiner}",
                f"--tokens={tokens}",
                "--model-type=nemo_transducer",
                "--num-threads=4",
                str(wav_path),
            ]

        raise RuntimeError(f"Unsupported model kind: {spec['kind']}")

    @staticmethod
    def _parse_sherpa_output(combined: str) -> str:
        # sherpa-onnx-offline prints a JSON object line containing {"text": "..."}
        for line in reversed(combined.splitlines()):
            stripped = line.strip()
            if stripped.startswith("{") and '"text"' in stripped:
                try:
                    data = json.loads(stripped)
                    if isinstance(data, dict) and isinstance(data.get("text"), str):
                        return data["text"].strip()
                except json.JSONDecodeError:
                    continue
        return ""

    async def _transcribe(self, pcm_bytes: bytes, duration_sec: float) -> str:
        if self.settings.get("mock_mode", False):
            await asyncio.sleep(0.25)
            return f"Hello from Decky Add-Dict ({duration_sec:.1f}s)"

        if duration_sec < 0.25:
            return ""

        binary = self._detect_sherpa_bin()
        model_id = str(self.settings.get("active_model", "moonshine-tiny-en"))
        if not binary or not self._is_model_installed(model_id):
            raise RuntimeError(
                "Local STT model not installed. Open Decky Add-Dict in Decky and click 'Download & Install'."
            )

        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
            wav_path = Path(tmp.name)

        try:
            with wave.open(str(wav_path), "wb") as wf:
                wf.setnchannels(CHANNELS)
                wf.setsampwidth(SAMPLE_WIDTH)
                wf.setframerate(SAMPLE_RATE)
                wf.writeframes(pcm_bytes)

            cmd = self._build_sherpa_cmd(binary, model_id, wav_path)
            env = os.environ.copy()
            lib_dir = str(self._engine_dir() / "lib")
            env["LD_LIBRARY_PATH"] = f"{lib_dir}:{env.get('LD_LIBRARY_PATH', '')}".rstrip(":")

            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env,
            )
            stdout, stderr = await proc.communicate()
            combined = (
                stdout.decode("utf-8", errors="replace")
                + "\n"
                + stderr.decode("utf-8", errors="replace")
            )
            if proc.returncode != 0:
                raise RuntimeError(
                    stderr.decode("utf-8", errors="replace").strip()[-300:]
                    or f"sherpa-onnx-offline failed with code {proc.returncode}"
                )
            text = self._parse_sherpa_output(combined)
            if self.settings.get("strip_trailing_period", True):
                # Strip a single trailing period (ideal for search bars), but keep ellipses ("...") and ? / !
                if text.endswith(".") and not text.endswith(".."):
                    text = text[:-1].rstrip()
            return text
        finally:
            wav_path.unlink(missing_ok=True)
