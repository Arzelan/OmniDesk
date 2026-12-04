/**
 * OmniDesk 2.0 通道串行调度器（Lane Queue，借鉴 OpenClaw）
 * 保证同一小助手（如 agent:default）的后台反思、记忆写入与状态更新按序串行执行，避免并发写坏状态
 */

class LaneQueue {
  constructor() {
    /** @type {Map<string, Promise<any>>} */
    this.lanes = new Map();
    /** @type {Map<string, number>} */
    this.depths = new Map();
  }

  enqueue(laneKey, taskFn) {
    const key = String(laneKey || 'default');
    const prev = this.lanes.get(key) || Promise.resolve();
    this.depths.set(key, (this.depths.get(key) || 0) + 1);

    const next = prev
      .catch(() => {})
      .then(() => taskFn())
      .finally(() => {
        const left = Math.max(0, (this.depths.get(key) || 1) - 1);
        if (left === 0) {
          this.depths.delete(key);
          if (this.lanes.get(key) === next) this.lanes.delete(key);
        } else {
          this.depths.set(key, left);
        }
      });

    this.lanes.set(key, next);
    return next;
  }

  getStats() {
    const activeLanes = {};
    for (const [k, v] of this.depths.entries()) activeLanes[k] = v;
    return { activeCount: this.depths.size, activeLanes };
  }
}

const laneQueue = new LaneQueue();

module.exports = {
  LaneQueue,
  laneQueue
};
