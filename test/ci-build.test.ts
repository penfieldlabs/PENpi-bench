/** The stock agent is built reproducibly: pinned commit, the release's own model data, offline. Run: node --test test/ */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

test("build-pi.sh pins the commit and the release tarball's sha256, and builds offline", () => {
	const s = read("scripts/build-pi.sh");
	assert.match(s, /PI_COMMIT="abe508e1b89912adde45528136c3221eb69acdd7" # Pi v1\.1\.0/);
	assert.match(s, /PI_COMMIT="4a080252f06caf63a525d7873c5d94d3c23887e0" # Pi v1\.4\.0/);
	assert.match(s, /PI_COMMIT="f9a26365568127461c47a07a37dcb42c140a3ac5" # Pi v1\.5\.0/);
	assert.match(s, /PI_SOURCE_SHA256="577ace662a466326d1a4b41f813579aeb5957679e796c577bae65820faea5d9a"/, "v1.5.0's tarball (the 0.7.0 gate's stock)");
	assert.match(s, /PI_COMMIT="dd30101cfc5b0609411dd80b6f93adbc14db14cf" # Pi v1\.5\.1/);
	assert.match(s, /PI_SOURCE_SHA256="157304c7d1273b53d1dfe9f533f7616bd43a9c3ba0154625fe23563ba0807dfb"/, "v1.5.1's tarball (the 0.8.0 gate's stock)");
	assert.match(s, /PI_COMMIT="faac585884ae2c013a6b1400f3e9e77f10b34bac" # Pi v1\.6\.0/);
	assert.match(s, /PI_SOURCE_SHA256="14519e288e84e713629b220bb6ade6818e32d4ff23f205fd80a7cc49dedc413e"/, "v1.6.0's tarball (the 0.10.0 stock)");
	assert.match(s, /PI_COMMIT="23b38e60d3506a7fefc2b31db65e680f4d7a8350" # Pi v1\.10\.0/);
	assert.match(s, /PI_SOURCE_SHA256="72f70d8e9cfa430a7ab26761655e6e240fb706e7641af8377c481e2166b1a612"/, "v1.10.0's tarball (the 0.11.x / 0.2.0 stock)");
	assert.equal(s.match(/PI_SOURCE_SHA256="[0-9a-f]{64}"/g)?.length, 6, "each version's tarball is pinned");
	assert.match(s, /version="\$\{2:-1\.1\.0\}"/, "1.1.0 stays the default (the 0.5.0 gate's stock)");
	assert.match(s, /sha256sum -c/);
	assert.match(s, /npm run build:offline/);
	// `npm run build` regenerates the model data from live catalogs: never in this script
	assert.doesNotMatch(s.replace(/^#.*$/gm, ""), /npm run build(?!:offline)/);
});

test("CI's mock job and the README's quick start build Pi v1.10.0 with build-pi.sh", () => {
	const ci = read(".github/workflows/ci.yml");
	assert.match(ci, /run: scripts\/build-pi\.sh pi 1\.10\.0$/m);
	assert.doesNotMatch(ci, /npm run build(?!:offline)/);
	assert.match(read("README.md"), /scripts\/build-pi\.sh \.\.\/pi 1\.10\.0 /);
});
