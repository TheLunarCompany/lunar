// A simple class to watch a value and notify listeners when it changes.
// A custom `equalFn` can be provided to determine if the new value is different from the current one.
export class Watched<T> {
  private value: T;
  private equalFn: EqualFn<T>;
  private listeners: Array<(value: T) => void> = [];

  constructor(initialValue: T, equalFn?: (a: T, b: T) => boolean) {
    this.value = initialValue;
    this.equalFn = equalFn || ((a, b): boolean => a === b);
  }

  get(): T {
    return this.value;
  }

  set(newValue: T): void {
    if (this.equalFn(this.value, newValue)) {
      return;
    }
    this.value = newValue;
    this.notifyListeners();
  }

  // Returns a function that removes this listener; calling it again does nothing.
  addListener(listener: (value: T) => void): () => void {
    const entry = (value: T): void => listener(value);
    this.listeners.push(entry);
    return (): void => {
      this.listeners = this.listeners.filter((other) => other !== entry);
    };
  }

  private notifyListeners(): void {
    // A copy, so a listener that removes itself does not make the loop skip the next one.
    for (const listener of [...this.listeners]) {
      listener(this.value);
    }
  }
}

type EqualFn<T> = (a: T, b: T) => boolean;
