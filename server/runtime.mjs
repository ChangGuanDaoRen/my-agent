// 进程内共享的运行状态：正在跑的会话、每轮子进程句柄。
export const running = new Set();
export const queued = new Set(); // 已被 Host 接收但尚未真正开始模型执行的请求（queued ≠ running）
export const children = new Map();
