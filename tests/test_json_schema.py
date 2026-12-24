# SPDX-License-Identifier: Apache-2.0
"""Unit tests for the shared zero-dependency JSON Schema validator."""

from __future__ import annotations

import math

from cardvision.core.json_schema import fits_pattern, schema_errors


def test_fits_pattern_rejects_trailing_newline():
    assert fits_pattern(r"^[a-z]+$", "abc")
    assert not fits_pattern(r"^[a-z]+$", "abc\n")
    assert fits_pattern(r"foo\$", "foo$")


def test_json_equality_distinguishes_bool_from_int():
    assert schema_errors(True, {"const": 1})
    assert schema_errors(1, {"const": True})
    assert schema_errors(True, {"enum": [0, 1]})
    assert not schema_errors(1, {"enum": [0, 1]})
    assert schema_errors(math.nan, {"type": "number"})
    assert schema_errors(math.inf, {"type": "number"})


def test_not_unique_items_and_conditional_branches():
    schema = {
        "type": "object",
        "properties": {
            "kind": {"enum": ["a", "b"]},
            "tags": {"type": "array", "items": {"type": "string"}, "uniqueItems": True},
            "secret": {"not": {"const": "forbidden"}},
        },
        "if": {"properties": {"kind": {"const": "a"}}, "required": ["kind"]},
        "then": {"required": ["tags"]},
    }
    assert not schema_errors({"kind": "a", "tags": ["x", "y"], "secret": "ok"}, schema)
    assert schema_errors({"kind": "a"}, schema)
    assert schema_errors({"kind": "a", "tags": ["x", "x"]}, schema)
    assert schema_errors({"kind": "b", "secret": "forbidden"}, schema)
