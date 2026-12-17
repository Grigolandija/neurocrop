// Input readings are ordered by timestamp. Carry only actual values, per sensor and metric.
export function* fiveMinuteExportRows(readings, nodeColumns, metrics, from, to) {
  const interval = 5 * 60_000;
  const start = Math.floor(from / interval) * interval;
  const last = new Map();
  let next = 0;
  for (let time = start; time <= to; time += interval) {
    const values = new Array(1 + nodeColumns.size * metrics.length).fill(null);
    while (next < readings.length && new Date(readings[next].time).getTime() < time + interval) {
      const reading = readings[next++];
      const column = nodeColumns.get(reading.dev_eui.toLowerCase());
      if (!column) continue;
      const observedAt = new Date(reading.time).getTime();
      metrics.forEach((metric, index) => {
        const value = metric.value(reading);
        if (value === null || value === undefined) return;
        const position = 1 + (column - 1) * metrics.length + index;
        values[position] = value;
        if (metric.carry && reading.allow_carry !== false) last.set(position, { value, observedAt });
      });
    }
    for (const [position, reading] of last) {
      if (time - reading.observedAt > interval) {
        last.delete(position);
      } else if (values[position] === null) {
        values[position] = reading.value;
      }
    }
    yield { time, values };
  }
}

export function groupOriginalReadings(readings, nodeKeys) {
  const groups = new Map(nodeKeys.map(key => [key, []]));
  for (const reading of readings) groups.get(reading.dev_eui.toLowerCase())?.push(reading);
  return [...groups.values()];
}

export function* originalExportRows(groupedReadings, metrics, formatTime) {
  function* readingsForNode(readings) {
    for (const reading of readings) {
      const values = metrics.map(metric => metric.value(reading));
      if (values.every(value => value === null || value === undefined)) continue;
      yield [formatTime(reading.time), ...values];
    }
  }

  const nodes = groupedReadings.map(readingsForNode);
  const empty = Array(1 + metrics.length).fill(null);
  while (true) {
    const next = nodes.map(node => node.next());
    if (next.every(result => result.done)) return;
    yield next.flatMap(result => result.done ? empty : result.value);
  }
}
