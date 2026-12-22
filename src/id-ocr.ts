export function extractIdNumber(text: string): string {
  const lines = text.toUpperCase().split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const idLabel = /\b(?:ID\s*(?:NO\.?|N0\.?|NUMBER)|IDENTITY\s*(?:NO\.?|N0\.?|NUMBER)|NATIONAL\s*ID|SERIAL\s*(?:NO\.?|N0\.?|NUMBER))\b/u;
  const normalizeDigits = (value: string): string => value
    .replace(/[OQ|]/gu, "0")
    .replace(/[IL!]/gu, "1")
    .replace(/S/gu, "5")
    .replace(/B/gu, "8")
    .replace(/[^0-9]/gu, "");
  const extractCandidate = (value: string): string => {
    const candidates = value.match(/[0-9OQILSB|!][0-9OQILSB|!\s-]{4,10}[0-9OQILSB|!]/gu) ?? [];
    for (const candidate of candidates) {
      if (candidate.replace(/[^0-9]/gu, "").length < 5) continue;
      const digits = normalizeDigits(candidate);
      if (/^\d{6,12}$/u.test(digits)) return digits;
    }
    return "";
  };
  for (let index = 0; index < lines.length; index += 1) {
    const match = idLabel.exec(lines[index]);
    if (match) {
      const region = [
        lines[index].slice(match.index + match[0].length),
        lines[index + 1] ?? "",
        lines[index + 2] ?? "",
      ].join(" ");
      const candidate = extractCandidate(region);
      if (candidate) return candidate;
    }
  }
  return extractCandidate(text.toUpperCase());
}

function cleanName(value: string): string {
  const candidate = value
    .replace(/^[\s:;|,.-]+|[\s:;|,.-]+$/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (candidate.length < 3 || candidate.length > 100 || /\d/u.test(candidate)) return "";
  const ignored = /\b(?:REPUBLIC|KENYA|IDENTITY|NATIONAL|CARD|SERIAL|NUMBER|NAME|NAMES|SURNAME|OTHER|FULL|GIVEN|FAMILY|SEX|DATE|BIRTH|DISTRICT|TRIBE|CLAN|SIGNATURE|HOLDER|CITIZEN|MALE|FEMALE)\b/u;
  if (ignored.test(candidate)) return "";
  const words = candidate.split(" ");
  if (!words.every((word) => /^\p{L}[\p{L}'’-]*$/u.test(word) && [...word].length > 1)) return "";
  return words.map((word) => `${word[0]}${word.slice(1).toLowerCase()}`).join(" ");
}

export function extractName(text: string): string {
  const lines = text.toUpperCase().split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const parts: string[] = [];
  const nameLabel = /^(?:(?:FULL|GIVEN|OTHER|FIRST|FAMILY)\s+)?NAMES?\b(?:\s+OF\s+(?:HOLDER|CARDHOLDER))?|^(?:SURNAME|FAMILY\s+NAME|GIVEN\s+NAME)\b/u;
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^((?:(?:FULL|GIVEN|OTHER|FIRST|FAMILY)\s+)?NAMES?\b(?:\s+OF\s+(?:HOLDER|CARDHOLDER))?|SURNAME|FAMILY\s+NAME|GIVEN\s+NAME)\s*[:\-]?\s*(.*)$/u);
    if (match) {
      const value = cleanName(match[2]);
      const next = cleanName(lines[index + 1] ?? "");
      if (value) parts.push(value);
      else if (next && nameLabel.test(lines[index])) parts.push(next);
    }
  }
  const labelledName = [...new Set(parts)].join(" ");
  if (labelledName.split(" ").length >= 2) return labelledName;

  const excluded = /\b(?:REPUBLIC|KENYA|IDENTITY|NATIONAL|CARD|SERIAL|NUMBER|SEX|DATE|BIRTH|DISTRICT|TRIBE|CLAN|SIGNATURE|HOLDER|CITIZEN|MALE|FEMALE)\b/u;
  for (const line of lines) {
    if (!/\b[A-Z]{2,}\b/u.test(line) || /\d/u.test(line) || excluded.test(line)) continue;
    const name = cleanName(line);
    if (name && name.split(" ").length >= 2 && name.split(" ").length <= 5) return name;
  }
  return "";
}

export function detectCardSide(text: string): "FRONT" | "BACK" | undefined {
  const normalized = text.toUpperCase().replace(/\s+/gu, " ");
  const frontIndicators = [
    /\bREPUBLIC OF KENYA\b/u,
    /\bNATIONAL IDENTITY CARD\b/u,
    /\b(?:ID|IDENTITY)\s*(?:NO|NUMBER)\b/u,
    /\b(?:DATE|PLACE) OF BIRTH\b/u,
    /\bSURNAME\b/u,
    /\bOTHER NAMES\b/u,
  ];
  const backIndicators = [
    /\b(?:FINGER|THUMB)\s*PRINT\b/u,
    /\bPLACE OF ISSUE\b/u,
    /\bDATE OF ISSUE\b/u,
    /\bDISTRICT OF ISSUE\b/u,
    /\bSERIAL\s*(?:NO|NUMBER)\b/u,
  ];
  const frontScore = frontIndicators.filter((indicator) => indicator.test(normalized)).length;
  const backScore = backIndicators.filter((indicator) => indicator.test(normalized)).length;
  if (frontScore >= 2 && frontScore > backScore) return "FRONT";
  if (backScore >= 2 && backScore > frontScore) return "BACK";
  return undefined;
}
