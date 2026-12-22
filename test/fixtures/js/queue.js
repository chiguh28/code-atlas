class Queue {
  constructor() {
    this.items = [];
  }
  push(item) {
    this.items.push(item);
  }
  drain(fn) {
    while (this.items.length) fn(this.items.shift());
  }
}
module.exports = { Queue };
