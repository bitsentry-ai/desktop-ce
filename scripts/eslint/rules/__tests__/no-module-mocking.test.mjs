import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { noModuleMockingRule } from "../no-module-mocking.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({ languageOptions: { parser: tseslint.parser } });
const moduleMock = [{ messageId: "moduleMock" }];

ruleTester.run("no-module-mocking", noModuleMockingRule, {
  valid: [
    "vi.fn(); vi.spyOn(console, 'log'); vi.hoisted(() => ({})); vi.mocked(value);",
    "const vi = { mock() {} }; vi.mock('./module');",
    "function test(jest: { mock(): void }) { jest.mock('./module'); }",
    "import { vi as localVi } from './helpers'; localVi.mock('./module');",
    "jest.fn(); jest.spyOn(console, 'log'); jest.requireActual('./module'); vi.stubGlobal('fetch', fake);",
    "import helpers = require('./helpers'); helpers.mock('./module');",
  ],
  invalid: [
    { code: "vi.mock('./user-store');", errors: moduleMock },
    { code: "vi.doMock('./user-store');", errors: moduleMock },
    { code: "vi['unstable_mockModule']('./user-store');", errors: moduleMock },
    { code: "jest.mock('./user-store');", errors: moduleMock },
    { code: "jest['doMock']('./user-store');", errors: moduleMock },
    { code: "jest.unstable_mockModule('./user-store');", errors: moduleMock },
    { code: "jest.setMock('./user-store', fake);", errors: moduleMock },
    { code: "type jest = string; jest.mock('./user-store');", errors: moduleMock },
    { code: "import { vi } from 'vitest'; vi.mock('./user-store');", errors: moduleMock },
    { code: "import { vi as testApi } from 'vitest'; testApi.mock('./user-store');", errors: moduleMock },
    { code: "import { jest } from '@jest/globals'; jest.mock('./user-store');", errors: moduleMock },
    {
      code: "import { jest as testApi } from '@jest/globals'; testApi.mock('./user-store');",
      errors: moduleMock,
    },
  ],
});
