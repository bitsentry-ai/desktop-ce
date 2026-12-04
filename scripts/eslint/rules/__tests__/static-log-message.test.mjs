import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { staticLogMessageRule } from "../static-log-message.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({ languageOptions: { parser: tseslint.parser } });
const dynamicMessage = [{ messageId: "dynamicMessage" }];

ruleTester.run("static-log-message", staticLogMessageRule, {
  valid: [
    "const id = 1; logger.log(`run ${id}`);",
    "import log from 'electron-log/main'; log.info('a' + 'b' + ('c' + 'd'));",
    "import log from 'electron-log'; const id = 1; log.info('run', { id }); log.scope('x').silly('run'); log.info(`a` + 'b');",
    "import log from 'electron-log'; const id = 1; console.log(`run ${id}`); auditLog.error(`bad ${id}`);",
    "import log from 'electron-log'; const id = 1; log.warn(message); log.error(error); log.warn('run', `detail ${id}`);",
  ],
  invalid: [
    {
      code: "import log from 'electron-log/main'; const id = 1; log.scope('x').info(`run ${id}`);",
      errors: dynamicMessage,
    },
    {
      code: "import * as desktop from 'electron-log/renderer'; const id = 1; desktop.fatal('run ' + id);",
      errors: dynamicMessage,
    },
    {
      code: "import { default as electron } from 'electron-log'; const id = 1; electron.debug('a' + ('b' + id));",
      errors: dynamicMessage,
    },
  ],
});
