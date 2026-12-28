import { join } from "node:path";

import { includeIgnoreFile } from "@eslint/compat";
import js from "@eslint/js";
import tseslint from "typescript-eslint";

// Rules that read types run on the code that stays here: the broker and the service's own
// layer (HTTP app, sign-in checking, connections, logging, public pages, usage). The tools and
// cards are moving to galaxyproject/galaxy-mcp, where they are linted.
const typeChecked = [
  "apps/broker/src/**/*.ts",
  "apps/service/src/{app,auth,galaxy-connection,index,public-pages,request-log,usage}.ts",
];

export default tseslint.config(
  // What Git ignores (builds, dependencies, virtualenvs, local copies) is not ours to lint.
  includeIgnoreFile(join(import.meta.dirname, ".gitignore")),
  { linterOptions: { reportUnusedDisableDirectives: "error" } },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["apps/*/src/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "NewExpression[callee.name='Promise'] CallExpression[callee.name='setTimeout']" +
            ":matches([arguments.0.name='resolve'], [arguments.0.type='ArrowFunctionExpression'])",
          message:
            "Pause with setTimeout from node:timers/promises and its signal: a hand-made pause " +
            "leaves its abort listener behind.",
        },
      ],
    },
  },
  {
    // Faults go through logFault, which logs which error it was and never a message that can
    // quote a key. index.ts reports starting and failing to start.
    files: ["apps/broker/src/**/*.ts"],
    ignores: ["apps/broker/src/{faults,index}.ts"],
    rules: { "no-console": "error" },
  },
  {
    files: ["tests/{unit,integration,contract}/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.object.name='Response'][callee.property.name='json'][arguments.length=1]",
          message:
            "Answer as Galaxy does with galaxyReply (tests/helpers/galaxy-reply.ts), which checks " +
            "the fields against its API description; otherReply is for anything else.",
        },
      ],
    },
  },
  {
    files: typeChecked,
    extends: [tseslint.configs.recommendedTypeCheckedOnly],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
);
