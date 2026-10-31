export function defineTool(definition) {
  const entries = Object.entries(definition.parameters ?? {})
  return {
    ...definition,
    parameters: {
      type: 'object',
      properties: Object.fromEntries(entries.map(([name, value]) => [name, {
        type: value.type,
        description: value.description,
      }])),
      required: entries.filter(([, value]) => value.required).map(([name]) => name),
      additionalProperties: false,
    },
  }
}
