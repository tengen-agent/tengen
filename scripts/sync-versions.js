#!/usr/bin/env node

/**
 * Keep internal package dependencies on the workspace protocol during a version bump.
 * Public packages are independently versioned.
 */

import { existsSync, readFileSync, writeFileSync, readdirSync } from 'fs';
import { join } from 'path';

const packagesDir = join(process.cwd(), 'packages');
const packageDirs = readdirSync(packagesDir, { withFileTypes: true })
	.filter(dirent => dirent.isDirectory())
	.map(dirent => dirent.name);

// Read all package.json files and build version map
const packages = {};
const versionMap = {};

for (const dir of packageDirs) {
	const pkgPath = join(packagesDir, dir, 'package.json');
	if (!existsSync(pkgPath)) continue;
	const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
	packages[dir] = { path: pkgPath, data: pkg };
	versionMap[pkg.name] = pkg.version;
}

console.log('Current versions:');
for (const [name, version] of Object.entries(versionMap).sort()) {
	console.log(`  ${name}: ${version}`);
}

// Verify all versions are the same (lockstep)
const versions = new Set(Object.entries(versionMap).filter(([name]) => !name.startsWith("@tengen-agent/")).map(([, version]) => version));
if (versions.size > 1) {
	console.error('\n❌ ERROR: Internal package versions differ!');
	console.error('Expected lockstep versioning. Run one of:');
	console.error('  pnpm run version:patch');
	console.error('  pnpm run version:minor');
	console.error('  pnpm run version:major');
	process.exit(1);
}

console.log('\n✅ Internal packages at same version (lockstep)');

// Update all inter-package dependencies
let totalUpdates = 0;
for (const pkg of Object.values(packages)) {
	let updated = false;
	for (const field of ['dependencies', 'devDependencies']) {
		for (const [depName, currentVersion] of Object.entries(pkg.data[field] ?? {})) {
			// 发布时 pnpm 将 workspace 协议转换为版本范围；无需在源码中将其改成 registry 引用。
			if (!Object.hasOwn(versionMap, depName) || currentVersion.startsWith('workspace:')) continue;
			console.log(`${pkg.data.name}: ${depName} ${currentVersion} → workspace:^ (${field})`);
			pkg.data[field][depName] = 'workspace:^';
			updated = true;
			totalUpdates++;
		}
	}

	if (updated) {
		writeFileSync(pkg.path, JSON.stringify(pkg.data, null, '\t') + '\n');
	}
}

if (totalUpdates === 0) {
	console.log('\nAll inter-package dependencies already in sync.');
} else {
	console.log(`\n✅ Updated ${totalUpdates} dependency version(s)`);
}
