/** Reserved opt-in admin UI. Fail closed until RFC-006 is implemented. */
export function standaloneAdminUI(): never {
  throw new Error("Standalone admin UI is not implemented in Slice 0.");
}
