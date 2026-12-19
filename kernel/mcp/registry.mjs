// Host 工具注册表：统一管理内置工具与 MCP 工具，检测重名不让先连上的服务被静默覆盖。
export function createToolRegistry() {
  const byName = new Map();
  const conflicts = [];
  return {
    register(tool) {
      const name = String(tool?.name ?? '');
      if (!name) return false;
      if (byName.has(name)) {
        conflicts.push(name);
        return false;
      }
      byName.set(name, tool);
      return true;
    },
    has(name) { return byName.has(name); },
    get(name) { return byName.get(name) ?? null; },
    remove(name) { return byName.delete(name); },
    replace(name, tool) { if (!byName.has(name)) return false; byName.set(name, tool); return true; },
    list() { return [...byName.values()]; },
    conflicts() { return conflicts.slice(); },
  };
}
