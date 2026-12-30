/** Raised without column context. The generator adds the query and the column. */
export class UnsupportedGoType extends Error {
  constructor(
    message: string,
    public suggestion: string,
  ) {
    super(message);
  }
}
