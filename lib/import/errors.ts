type ImportErrorCode =
  | "INVALID_ARCHIVE"
  | "UNSUPPORTED_VERSION"
  | "INVALID_DATA"
  | "EMPTY"
  | "TOO_LARGE"
  | "ATTACHMENT_INVALID"
  | "ATTACHMENT_LIMIT"
  | "QUOTA_EXCEEDED"
  | "UNAUTHENTICATED"
  | "PASSWORD_CHANGE_REQUIRED";

export class ImportError extends Error {
  readonly code: ImportErrorCode;
  constructor(code: ImportErrorCode) {
    super(code);
    this.code = code;
  }
}
