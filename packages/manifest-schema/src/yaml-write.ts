/**
 * How Kortix writes manifest YAML. A person reads and edits kortix.yaml and
 * its imported files by hand, so a multi-line string (an agent prompt, a
 * trigger prompt) is saved as a literal block (`|`): every line as typed, no
 * line folded, no blank line doubled. The data round-trips exactly.
 */

/**
 * The `yaml` options every manifest writer renders a value with. A multi-line
 * string is a literal block (`|`) that keeps each line as typed, and no line
 * is folded: a person can read and edit a prompt in the file. A string a
 * literal block cannot hold (a control character such as `\r`, or spaces
 * after the last line break) is double-quoted by the `yaml` library itself.
 * Never an alias: kortix.yaml's readers refuse one.
 */
export const MANIFEST_YAML_OPTIONS = { aliasDuplicateObjects: false, blockQuote: 'literal', lineWidth: 0 } as const;

/**
 * The `yaml` options a writer renders a whole parsed manifest with
 * (`Document.toString`): every block scalar a literal block (an old folded
 * `>` prompt is saved as `|`, same text), no line folded, no padding inside
 * `[a, b]` or `{a: 1}`.
 */
export const MANIFEST_DOCUMENT_OPTIONS = { blockQuote: 'literal', lineWidth: 0, flowCollectionPadding: false } as const;
