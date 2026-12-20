export class Problem extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly retryable = false,
    public readonly fields?: Record<string, string>
  ) {
    super(message)
    this.name = 'Problem'
  }
}
