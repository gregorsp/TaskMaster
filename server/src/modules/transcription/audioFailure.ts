/** Fehler der Audio-Pipeline mit Retry-/HTTP-Semantik (wird von der Audio-Queue ausgewertet). */
export class AudioFailure extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterSec?: number;
  readonly httpStatus?: number;

  constructor(details: {
    code: string;
    message: string;
    retryable?: boolean;
    retryAfterSec?: number;
    httpStatus?: number;
  }) {
    super(details.message);
    this.name = "AudioFailure";
    this.code = details.code;
    this.retryable = details.retryable ?? false;
    this.retryAfterSec = details.retryAfterSec;
    this.httpStatus = details.httpStatus;
  }
}
