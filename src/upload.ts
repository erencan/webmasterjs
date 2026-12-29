/** What a request to the managed service signs. Shared by both ends. */
export interface UploadRequest {
  method: string;
  path: string;
  time: number;
  /** SHA-256 of the live manifest this change was based on, "none", or "". */
  expected: string;
  bodyHash: string;
}

// The first line keeps this apart from manifests, which use the same key.
export const signedText = ({ method, path, time, expected, bodyHash }: UploadRequest) =>
  ["webmasterjs-upload/1", method, path, time, expected, bodyHash].join("\n");
