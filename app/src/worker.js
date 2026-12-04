import { createHandler } from './handler.js';

const handle = createHandler((msg, transfer = []) => self.postMessage(msg, transfer));
self.onmessage = (ev) => handle(ev.data);
