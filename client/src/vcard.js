// Minimal vCard (.vcf) parser for the WhatsApp bulk sender.
//
// Only phone numbers and display names are needed, so this is deliberately
// small. It handles the formats produced by Google Contacts, Android, Apple and
// WhatsApp: folded lines, quoted-printable escapes, `tel:` URIs, item groups
// (`item1.TEL`), several TEL lines per contact and `N:Last;First` fallbacks.

function decodeQuotedPrintable(value) {
  return String(value || '')
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function unfurl(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/=\n/g, '') // quoted-printable soft line break
    .replace(/\n[ \t]/g, ''); // RFC 6350 line folding
}

// The value of a content line = everything after the first colon. The first
// colon can never be part of the property/parameters, even with `tel:` URIs.
function fieldValue(line) {
  const index = line.indexOf(':');
  return index < 0 ? '' : line.slice(index + 1).trim();
}

function contactName(card) {
  for (const line of card) {
    if (/^FN[;:]/i.test(line)) {
      const name = decodeQuotedPrintable(fieldValue(line)).replace(/\s+/g, ' ').trim();
      if (name) return name;
    }
  }
  for (const line of card) {
    if (/^N[;:]/i.test(line)) {
      // N:Last;First;Middle;Prefix;Suffix
      const parts = decodeQuotedPrintable(fieldValue(line))
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean);
      if (parts.length) return parts.reverse().join(' ');
    }
  }
  return '';
}

// Names are shown in the same textarea that takes "Name 0300..." lines, and the
// server splits that box on commas and semicolons - so strip them here.
function safeName(name) {
  return String(name || '')
    .replace(/[,;]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseVCard(text) {
  const cards = [];
  let current = null;

  for (const line of unfurl(text).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^BEGIN:VCARD$/i.test(trimmed)) {
      current = [];
      continue;
    }
    if (/^END:VCARD$/i.test(trimmed)) {
      if (current) cards.push(current);
      current = null;
      continue;
    }
    if (current) current.push(trimmed);
  }

  const contacts = [];
  const seen = new Set();
  let withoutNumber = 0;

  for (const card of cards) {
    const name = safeName(contactName(card));
    let found = 0;

    for (const line of card) {
      if (!/^(?:item\d+\.)?TEL[;:]/i.test(line)) continue;
      const value = decodeQuotedPrintable(fieldValue(line)).replace(/^tel:/i, '');

      for (const part of value.split(/[,;]/)) {
        const number = part.trim();
        const digits = number.replace(/\D/g, '');
        if (digits.length < 6) continue;
        const key = digits.replace(/^00/, '');
        if (seen.has(key)) continue;
        seen.add(key);
        contacts.push({ number, name, line: name ? `${name} ${number}` : number });
        found += 1;
      }
    }

    if (!found) withoutNumber += 1;
  }

  return { contacts, total: cards.length, without_number: withoutNumber, has_cards: cards.length > 0 };
}

// The contacts box also accepts a pasted vCard file. Other lines pass through
// untouched, exactly like before.
export function contactsFromInput(raw) {
  const text = String(raw || '');
  if (!/BEGIN:VCARD/i.test(text)) return { text, imported: 0 };
  const parsed = parseVCard(text);
  return { text: parsed.contacts.map((contact) => contact.line).join('\n'), imported: parsed.contacts.length };
}
