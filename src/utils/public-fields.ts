// Shapes returned by the unauthenticated read surface (REST API and MCP).
// These are allowlists: a new database column stays private until added here.

const FAQ_FIELDS = [
  'id', 'slug', 'categoryId', 'liveVersionId', 'isFeatured', 'sortOrder',
  'createdAt', 'updatedAt', 'question', 'answer', 'category', 'tags',
] as const;

const FAQ_VERSION_FIELDS = [
  'id', 'entryId', 'versionNumber', 'question', 'answer', 'searchKeywords',
  'sourceUrl', 'sourceTitle', 'status', 'publishedAt', 'createdAt', 'updatedAt',
] as const;

const GLOSSARY_FIELDS = [
  'id', 'term', 'slug', 'shortDefinition', 'longDefinition', 'abbreviation',
  'acronymExpansion', 'alternateNames', 'categoryId', 'exampleUsage', 'status',
  'createdAt', 'updatedAt', 'relatedTerms', 'category',
] as const;

function pick<T extends object, K extends string>(obj: T, keys: readonly K[]): Pick<T, Extract<keyof T, K>> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (key in obj) out[key] = (obj as Record<string, unknown>)[key];
  }
  return out as Pick<T, Extract<keyof T, K>>;
}

export function toPublicFaq<V extends object, T extends { version: V }>(faq: T & { version: V }) {
  return {
    ...pick<T, (typeof FAQ_FIELDS)[number]>(faq, FAQ_FIELDS),
    version: pick<T['version'], (typeof FAQ_VERSION_FIELDS)[number]>(faq.version, FAQ_VERSION_FIELDS),
  };
}

export function toPublicTerm<T extends object>(term: T) {
  return pick<T, (typeof GLOSSARY_FIELDS)[number]>(term, GLOSSARY_FIELDS);
}
