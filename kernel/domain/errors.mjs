// Phase 1 领域合同共用错误：纯领域模块的错误可以按 code 识别，不依赖文件系统/运行时。
export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(`${code}: ${message}`);
    this.name = 'DomainError';
    this.code = code;
    if (details && typeof details === 'object' && !Array.isArray(details)) this.details = { ...details };
  }
}

export const DomainValidationError = DomainError;
export const DomainTransitionError = DomainError;

export function isDomainError(error) {
  return error instanceof DomainError || (error instanceof Error && typeof error.code === 'string' && error.name === 'DomainError');
}
