# version-info

Small helpers around semantic versions. Source lives in `src/version-info.js`.

## Development

Run the tests with `npm test`.

## API

### `bumpKind(from, to)`

Returns `"major"`, `"minor"`, `"patch"` or `"none"` for how `to` differs from `from`.

### `isCompatible(version, range)`

True when `version` satisfies `range`.
