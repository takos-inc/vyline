// Pure-JS Thrift surface used by @vyline/protocol (protocols & memory transports only).
// Deliberately avoids Thrift's Node net/http/https/tls/ws server modules.

import ThriftMod from "../../../node_modules/.bun/thrift@0.23.0/node_modules/thrift/lib/nodejs/lib/thrift/thrift.js";
import TCompactProtocolMod from "../../../node_modules/.bun/thrift@0.23.0/node_modules/thrift/lib/nodejs/lib/thrift/compact_protocol.js";
import TBinaryProtocolMod from "../../../node_modules/.bun/thrift@0.23.0/node_modules/thrift/lib/nodejs/lib/thrift/binary_protocol.js";
import TBufferedTransportMod from "../../../node_modules/.bun/thrift@0.23.0/node_modules/thrift/lib/nodejs/lib/thrift/buffered_transport.js";
import TFramedTransportMod from "../../../node_modules/.bun/thrift@0.23.0/node_modules/thrift/lib/nodejs/lib/thrift/framed_transport.js";

export const Thrift = ThriftMod;
export const TCompactProtocol = TCompactProtocolMod;
export const TBinaryProtocol = TBinaryProtocolMod;
export const TBufferedTransport = TBufferedTransportMod;
export const TFramedTransport = TFramedTransportMod;

export default {
  Thrift,
  TCompactProtocol,
  TBinaryProtocol,
  TBufferedTransport,
  TFramedTransport,
};
