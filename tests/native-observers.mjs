// Match native observer paths against the fields present in one setData call.
export function notifyObservers(definition, instance, changed) {
  for (const [paths, observer] of Object.entries(definition.observers ?? {})) {
    const matches = paths.split(',').some(path => {
      path = path.trim();
      if (path === '**') return true;
      const deep = path.endsWith('.**');
      const field = deep ? path.slice(0, -3) : path;
      return changed.some(key => key === field || (deep &&
        (key.startsWith(`${field}.`) || key.startsWith(`${field}[`))));
    });
    if (matches) observer.call(instance);
  }
}
