// Testes do mapeamento de teclas da ferramenta "computer" (sem abrir o Electron).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === "electron") return {}; // computer.js só usa o Electron em tempo de execução
  return load.call(this, request, ...rest);
};
const { macKeySpec, winKeys, xKey } = require("../computer.js");
Module._load = load;

const CMD = 0x100000, SHIFT = 0x20000, CTRL = 0x40000, ALT = 0x80000;

test("macOS: atalhos viram código de tecla + modificadores (CoreGraphics, sem System Events)", () => {
  assert.deepEqual(macKeySpec("cmd+v"), { code: 9, flags: CMD });
  assert.deepEqual(macKeySpec("Cmd+C"), { code: 8, flags: CMD });
  assert.deepEqual(macKeySpec("cmd+shift+t"), { code: 17, flags: CMD | SHIFT });
  assert.deepEqual(macKeySpec("ctrl+alt+delete"), { code: 117, flags: CTRL | ALT });
  assert.deepEqual(macKeySpec("enter"), { code: 36, flags: 0 });
  assert.deepEqual(macKeySpec("cmd+space"), { code: 49, flags: CMD });
  assert.deepEqual(macKeySpec("f5"), { code: 96, flags: 0 });
  assert.deepEqual(macKeySpec("cmd+,"), { code: 43, flags: CMD });
});

test("macOS: letra maiúscula leva shift; caractere sem tecla própria é digitado", () => {
  assert.deepEqual(macKeySpec("A"), { code: 0, flags: SHIFT });
  assert.deepEqual(macKeySpec("ç"), { text: "ç" });
  assert.deepEqual(macKeySpec("@"), { text: "@" });
});

test("macOS: combinação impossível dá erro claro", () => {
  assert.throws(() => macKeySpec("cmd+ç"), /Tecla desconhecida/);
  assert.throws(() => macKeySpec("hyper+a"), /Modificador desconhecido/);
  assert.throws(() => macKeySpec("cmd+tecladoido"), /Tecla desconhecida/);
});

test("Windows e Linux continuam iguais", () => {
  assert.equal(winKeys("ctrl+shift+t"), "^+t");
  assert.equal(winKeys("enter"), "{ENTER}");
  assert.equal(xKey("ctrl+alt+t"), "ctrl+alt+t");
  assert.equal(xKey("enter"), "Return");
});
