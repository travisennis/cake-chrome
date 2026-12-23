// Package cakeschema embeds the pinned cake stream-json/1 schema and its
// conformance fixtures.
package cakeschema

import "embed"

// StreamJSON1Schema is the published cake stream-json/1 schema pinned by
// ORIGIN.json.
//
//go:embed stream-json-1.schema.json
var StreamJSON1Schema []byte

// OriginJSON records the source revision and digest of the pinned schema.
//
//go:embed ORIGIN.json
var OriginJSON []byte

// Fixtures holds the published stream-json/1 fixture files.
//
//go:embed fixtures/*.jsonl
var Fixtures embed.FS
