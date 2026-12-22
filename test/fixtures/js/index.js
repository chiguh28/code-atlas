const { Queue } = require('./queue');
const util = require('./util');

let processed = 0;
const queue = new Queue();

function handle(item) {
  processed += 1;
  util.log(item);
}

async function main() {
  queue.push(1);
  queue.drain(handle);
  for (const x of [1, 2]) {
    if (x > 1) util.log(processed);
  }
}

main();
