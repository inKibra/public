import { format, inspect } from 'node:util';

const requiredUtil = require('node:util');

export default {
  async fetch() {
    return Response.json({
      inspect: requiredUtil.inspect({ answer: 42 }),
      format: format('value=%s', 42),
      sameInspect: requiredUtil.inspect === inspect,
      sameFormat: requiredUtil.format === format,
    });
  },
};
