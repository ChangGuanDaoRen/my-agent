// 进程内共享的运行状态：正在跑的会话、每轮子进程句柄。
export const running = new Set();
export const children = new Map();
