interface SteamAppOverview {
  display_name?: string;
}

interface SteamAppStore {
  allApps?: SteamAppOverview[];
}

interface IndexedTitle {
  title: string;
  compact: string; // lowercase alphanumeric, no spaces
}

let cachedIndex: IndexedTitle[] | null = null;
let cachedCount = -1;

function normalizeCompact(input: string): string {
  return input
    .toLowerCase()
    .replace(/[™®©]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function getLibraryIndex(): IndexedTitle[] {
  const apps = (window as unknown as { appStore?: SteamAppStore }).appStore?.allApps;
  if (!Array.isArray(apps) || apps.length === 0) return [];
  if (cachedIndex && cachedCount === apps.length) return cachedIndex;

  const seen = new Set<string>();
  const index: IndexedTitle[] = [];
  for (const app of apps) {
    const raw = app?.display_name?.trim();
    if (!raw) continue;
    const compact = normalizeCompact(raw);
    if (compact.length < 3 || seen.has(compact)) continue;
    seen.add(compact);
    index.push({ title: raw, compact });
  }

  cachedIndex = index;
  cachedCount = apps.length;
  return index;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  if (Math.abs(m - n) > 3) return Math.abs(m - n);

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function extractNumbers(input: string): string {
  // Normalize standalone Roman numerals II..V and Arabic digits so "Red Dead Redemption"
  // never fuzzy-matches "Red Dead Redemption 2" (or "Hades" -> "Hades II").
  const normalized = input
    .toLowerCase()
    .replace(/\bii\b/g, "2")
    .replace(/\biii\b/g, "3")
    .replace(/\biv\b/g, "4");
  return (normalized.match(/\d+/g) ?? []).join(",");
}

/**
 * Matches a short dictated phrase against the user's own Steam library titles
 * (0 MB extra storage; e.g., "Bro Tato" -> "Brotato", "Hollow Night" -> "Hollow Knight").
 */
export function matchSteamGameTitle(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return text;

  // Only run game-title matching on short query-like phrases (1 to 6 words)
  const wordCount = trimmed.split(/\s+/).length;
  if (wordCount > 6) return text;

  const compactQuery = normalizeCompact(trimmed);
  if (compactQuery.length < 4) return text;

  const index = getLibraryIndex();
  if (index.length === 0) return text;

  // Pass 1: exact space/punctuation-insensitive match (e.g., "Bro Tato" === "Brotato")
  for (const item of index) {
    if (item.compact === compactQuery) {
      return item.title;
    }
  }

  // Pass 2: tight Levenshtein fuzzy match for near-homophones (e.g., "Hollow Night" -> "Hollow Knight")
  if (compactQuery.length < 5) return text;

  const queryNumbers = extractNumbers(trimmed);
  let bestTitle: string | null = null;
  let bestScore = 0;

  for (const item of index) {
    if (extractNumbers(item.title) !== queryNumbers) continue;

    const maxLen = Math.max(compactQuery.length, item.compact.length);
    if (Math.abs(compactQuery.length - item.compact.length) > 2) continue;

    const dist = levenshtein(compactQuery, item.compact);
    if (dist > 2) continue;

    const similarity = 1 - dist / maxLen;
    if (similarity >= 0.82 && similarity > bestScore) {
      bestScore = similarity;
      bestTitle = item.title;
    }
  }

  return bestTitle ?? text;
}
