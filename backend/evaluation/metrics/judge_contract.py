from math import isfinite


def score_field(payload: dict, field: str) -> float:
    value = payload[field]
    if type(value) not in (int, float) or not isfinite(value) or not 0 <= value <= 1:
        raise ValueError(f"Invalid score for {field}")
    return round(float(value), 3)


def bool_field(payload: dict, field: str) -> bool:
    value = payload[field]
    if type(value) is not bool:
        raise ValueError(f"Invalid boolean for {field}")
    return value
