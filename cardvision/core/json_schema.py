# SPDX-License-Identifier: Apache-2.0
"""Lightweight JSON Schema Draft 2020-12 subset validator shared by manifest and refresh rules.

Covers the keywords used by ``cardvision/data/schema.py`` (``ROW_SCHEMA``) and
``cardvision/refresh/verdict.py`` (``rule_schema.json``) with zero dependencies beyond the
standard library. Tests verify agreement against ``jsonschema.Draft202012Validator``.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping
from typing import Any


def fits_pattern(pattern: str, text: str) -> bool:
    """Whether ``text`` fits a JSON Schema ``pattern``.

    A JSON Schema pattern may match anywhere in the text, and its ``$`` is the end of the text.
    Python's ``$`` also matches before a trailing line break, so a trailing unescaped ``$`` is
    translated to ``\\Z``.
    """
    if pattern.endswith("$") and not pattern.endswith("\\$"):
        pattern = pattern[:-1] + "\\Z"
    return re.search(pattern, text) is not None


def _has_type(value: Any, name: str) -> bool:
    if name == "null":
        return value is None
    if name == "boolean":
        return isinstance(value, bool)
    if name == "string":
        return isinstance(value, str)
    if name == "array":
        return isinstance(value, list)
    if name == "object":
        return isinstance(value, dict)
    if name not in ("integer", "number"):
        raise ValueError(f"schema type {name!r} is not supported here")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    if isinstance(value, float) and not math.isfinite(value):
        return False
    return name == "number" or isinstance(value, int) or float(value).is_integer()


def _same(a: Any, b: Any) -> bool:
    """Equality as JSON sees it: true is not 1."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    return a == b


def _where(path: str, key: str | int) -> str:
    if isinstance(key, int):
        return f"{path}[{key}]"
    return f"{path}.{key}" if path else key


def _resolve(schema: Any, root: Mapping[str, Any]) -> Any:
    while isinstance(schema, dict) and "$ref" in schema:
        ref = schema["$ref"]
        if not isinstance(ref, str) or not ref.startswith("#/"):
            raise ValueError(f"schema reference {ref!r} is not supported here")
        node: Any = root
        for part in ref.removeprefix("#/").split("/"):
            node = node[part]
        schema = node
    return schema


def schema_errors(
    value: Any,
    schema: Any,
    root: Mapping[str, Any] | None = None,
    path: str = "",
    *,
    root_label: str = "row",
) -> list[str]:
    """Return every structural error in ``value`` under ``schema``; empty when valid."""
    root = schema if root is None else root
    schema = _resolve(schema, root)
    here = path or root_label
    if schema is True:
        return []
    if schema is False:
        return [f"{here}: is not allowed here"]
    errors: list[str] = []

    if "const" in schema and not _same(value, schema["const"]):
        errors.append(f"{here}: must be {json.dumps(schema['const'])}, got {json.dumps(value)}")
    if "enum" in schema and not any(_same(value, option) for option in schema["enum"]):
        options = ", ".join(json.dumps(option) for option in schema["enum"])
        errors.append(f"{here}: must be one of {options}; got {json.dumps(value)}")
    if "type" in schema:
        names = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(_has_type(value, name) for name in names):
            errors.append(f"{here}: must be {' or '.join(names)}, got {json.dumps(value)}")
            return errors
    if "not" in schema and not schema_errors(value, schema["not"], root, path, root_label=root_label):
        errors.append(f"{here}: {json.dumps(value)} is not allowed here")

    if isinstance(value, str):
        if "minLength" in schema and len(value) < schema["minLength"]:
            errors.append(f"{here}: must have at least {schema['minLength']} characters")
        if "maxLength" in schema and len(value) > schema["maxLength"]:
            errors.append(f"{here}: must have at most {schema['maxLength']} characters")
        if "pattern" in schema and not fits_pattern(schema["pattern"], value):
            errors.append(f"{here}: {json.dumps(value)} does not have the required form ({schema['pattern']})")
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in schema and value < schema["minimum"]:
            errors.append(f"{here}: {value} is below the minimum {schema['minimum']}")
        if "maximum" in schema and value > schema["maximum"]:
            errors.append(f"{here}: {value} is above the maximum {schema['maximum']}")
    elif isinstance(value, list):
        if "minItems" in schema and len(value) < schema["minItems"]:
            errors.append(f"{here}: must have at least {schema['minItems']} items, has {len(value)}")
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            errors.append(f"{here}: must have at most {schema['maxItems']} items, has {len(value)}")
        if schema.get("uniqueItems") and len({json.dumps(x, sort_keys=True) for x in value}) != len(value):
            errors.append(f"{here}: items must be unique")
        if "items" in schema:
            for index, item in enumerate(value):
                errors.extend(schema_errors(item, schema["items"], root, _where(path, index), root_label=root_label))
    elif isinstance(value, dict):
        properties = schema.get("properties", {})
        for name in schema.get("required", []):
            if name not in value:
                errors.append(f'{here}: missing "{name}"')
        if "minProperties" in schema and len(value) < schema["minProperties"]:
            errors.append(f"{here}: must have at least {schema['minProperties']} entries")
        if "maxProperties" in schema and len(value) > schema["maxProperties"]:
            errors.append(f"{here}: must have at most {schema['maxProperties']} entries")
        for name, item in value.items():
            if "propertyNames" in schema:
                errors.extend(
                    schema_errors(name, schema["propertyNames"], root, _where(path, name) + " (the key)", root_label=root_label)
                )
            if name in properties:
                errors.extend(schema_errors(item, properties[name], root, _where(path, name), root_label=root_label))
            elif "additionalProperties" in schema:
                extra = schema["additionalProperties"]
                if extra is False:
                    errors.append(f'{here}: unknown field "{name}"')
                else:
                    errors.extend(schema_errors(item, extra, root, _where(path, name), root_label=root_label))

    if "anyOf" in schema and not any(
        not schema_errors(value, option, root, path, root_label=root_label) for option in schema["anyOf"]
    ):
        errors.append(f"{here}: {json.dumps(value)} is not an accepted value")
    for rule in schema.get("allOf", []):
        errors.extend(schema_errors(value, rule, root, path, root_label=root_label))
    if "if" in schema:
        branch = "then" if not schema_errors(value, schema["if"], root, path, root_label=root_label) else "else"
        if branch in schema:
            note = f" ({schema['$comment']})" if "$comment" in schema else ""
            errors.extend(
                message + note for message in schema_errors(value, schema[branch], root, path, root_label=root_label)
            )
    return errors
