/** A problem the person or the AI can fix. Shown without a stack trace. */
export class UserError extends Error {
  /** A page where the person can fix it. After that, the same step works. */
  url?: string;
  constructor(message: string, url?: string) {
    super(message);
    this.url = url;
  }
}
