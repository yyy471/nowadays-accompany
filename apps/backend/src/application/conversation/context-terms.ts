export function contextTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().match(/[a-z0-9_:-]{3,}|[\p{Script=Han}]{2,10}/gu) ?? [])]
    .filter((term) => !["arguments", "callid", "name", "null", "true", "false"].includes(term))
    .slice(0, 32);
}
