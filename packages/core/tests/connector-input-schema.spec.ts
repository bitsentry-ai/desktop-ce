import type { JsonObject } from "../src/shared/json";
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { buildConnectorInputSchema, type DesktopConnectorFieldDefinition } from '../src/features/connectors'

function stringField(
  overrides: Partial<DesktopConnectorFieldDefinition> = {},
): DesktopConnectorFieldDefinition {
  return {
    key: 'scope',
    label: 'Scope',
    type: 'string',
    required: true,
    ...overrides,
  }
}

describe('buildConnectorInputSchema', () => {
  it('publishes enumValues and keeps fields without them unchanged', () => {
    const schema = z.toJSONSchema(buildConnectorInputSchema([
      stringField({ enumValues: ['read', 'write', 'admin'] }),
      stringField({ key: 'name', label: 'Name' }),
    ])) as {
      properties: Record<string, JsonObject>;
    }

    expect(schema.properties.scope).toEqual({
      type: 'string',
      enum: ['read', 'write', 'admin'],
    })
    expect(schema.properties.name).toEqual({ type: 'string' })
  })

  it('rejects out-of-enum values with the existing error message', () => {
    const schema = buildConnectorInputSchema([
      stringField({ enumValues: ['read', 'write', 'admin'] }),
    ])
    const result = schema.safeParse({ scope: 'delete' })

    expect(result).toMatchObject({
      success: false,
      error: { issues: [{ message: 'Scope must be one of: read, write, admin.' }] },
    })
  })

  it('preserves the default while publishing enumValues', () => {
    const schema = buildConnectorInputSchema([
      stringField({
        required: false,
        defaultValue: 'read',
        enumValues: ['read', 'write', 'admin'],
      }),
    ])
    const jsonSchema = z.toJSONSchema(schema)

    expect(jsonSchema.properties?.scope).toEqual({
      default: 'read',
      type: 'string',
      enum: ['read', 'write', 'admin'],
    })
    expect(schema.parse({})).toEqual({ scope: 'read' })
  })
})
