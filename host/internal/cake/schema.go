package cake

import (
	"bytes"
	"encoding/json"
	"log"
	"sync"

	"github.com/santhosh-tekuri/jsonschema/v6"

	cakeschema "github.com/travisennis/cake-chrome/protocol/cake"
)

const (
	schemaDefLive   = "live_record"
	schemaDefReplay = "replay_record"
	schemaID        = "https://github.com/travisennis/cake/docs/schemas/stream-json-1.schema.json"
)

var (
	schemaMu      sync.Mutex
	schemaCache   = map[string]*jsonschema.Schema{}
	schemaErrors  = map[string]error{}
	schemaRootDoc map[string]any
)

func loadSchemaDocument() (map[string]any, error) {
	if schemaRootDoc != nil {
		return schemaRootDoc, nil
	}
	decoded, err := jsonschema.UnmarshalJSON(bytes.NewReader(cakeschema.StreamJSON1Schema))
	if err != nil {
		return nil, err
	}
	document, ok := decoded.(map[string]any)
	if !ok {
		return nil, errSchemaDocument
	}
	schemaRootDoc = document
	return document, nil
}

type schemaDocumentError string

func (e schemaDocumentError) Error() string { return string(e) }

const errSchemaDocument = schemaDocumentError("stream-json-1 schema is not an object")

// streamRecordSchema compiles the vendored stream-json/1 schema restricted to
// one record definition. Validation is diagnostic only: consumers keep
// processing known fields and ignore unknown record types and fields.
func streamRecordSchema(def string) (*jsonschema.Schema, error) {
	schemaMu.Lock()
	defer schemaMu.Unlock()
	if schema, ok := schemaCache[def]; ok {
		return schema, nil
	}
	if err, ok := schemaErrors[def]; ok {
		return nil, err
	}
	document, err := loadSchemaDocument()
	if err != nil {
		schemaErrors[def] = err
		return nil, err
	}
	raw, err := json.Marshal(document)
	if err != nil {
		schemaErrors[def] = err
		return nil, err
	}
	var subset map[string]any
	if err := json.Unmarshal(raw, &subset); err != nil {
		schemaErrors[def] = err
		return nil, err
	}
	subset["oneOf"] = []any{map[string]any{"$ref": "#/$defs/" + def}}
	compiler := jsonschema.NewCompiler()
	if err := compiler.AddResource(schemaID, subset); err != nil {
		schemaErrors[def] = err
		return nil, err
	}
	schema, err := compiler.Compile(schemaID)
	if err != nil {
		schemaErrors[def] = err
		return nil, err
	}
	schemaCache[def] = schema
	return schema, nil
}

// validateStreamRecord reports whether one decoded line conforms to the
// pinned stream-json/1 live or replay subset. Unknown record types and
// unknown fields are accepted by the pinned schema.
func validateStreamRecord(def string, raw []byte) error {
	schema, err := streamRecordSchema(def)
	if err != nil {
		return err
	}
	instance, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		return err
	}
	return schema.Validate(instance)
}

// diagnoseStreamRecord logs a bounded schema mismatch without copying record
// payloads into the host log. Validation never blocks stream processing.
func diagnoseStreamRecord(def string, raw []byte) {
	if err := validateStreamRecord(def, raw); err != nil {
		log.Printf("stream-json %s diagnostic: record does not conform to the pinned schema", def)
	}
}
