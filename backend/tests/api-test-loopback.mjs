// Restrict the isolated test API without changing production listener settings.
import { Server } from 'node:net';

const listen = Server.prototype.listen;
Server.prototype.listen = function (port, host, ...rest) {
  return listen.call(this, port, host === '0.0.0.0' ? '127.0.0.1' : host, ...rest);
};
