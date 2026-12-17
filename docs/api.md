# version-info

Small helpers around semantic versions. Source lives in `src/version-info.js`;
older helpers moved out of `src/semver-utils.js`.

## Development

Run the tests with `npm test`. Run `npm run lint` before you commit.

## API

### `bumpKind(from, to)`

Returns `"major"`, `"minor"`, `"patch"` or `"none"` for how `to` differs from `from`.

### `isCompatible(version, range)`

True when `version` satisfies `range`.

### `compareVersions(a, b)`

Returns a negative, zero or positive number, like `Array.prototype.sort` comparators.
