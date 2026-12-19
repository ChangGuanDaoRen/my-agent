// Phase 1 领域合同统一入口：ids / entities / states / events / compat。
// 所有模块均为纯领域逻辑，只依赖 Node 内置能力与纯领域模块；不读写存储、不启动工具或模型。
export * from './errors.mjs';
export * from './ids.mjs';
export * from './states.mjs';
export * from './entities.mjs';
export * from './events.mjs';
export * from './compat.mjs';
export * from './interruptions.mjs';
