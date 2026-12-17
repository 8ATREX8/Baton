/** An authorized file exceeded the caller's byte budget. Other read failures keep their original error. */
export class FileReadLimitError extends Error {}
