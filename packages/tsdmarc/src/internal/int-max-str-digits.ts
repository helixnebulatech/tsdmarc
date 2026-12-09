// A leaf module, so that internal/py and utils/timestamps can share it
// without importing each other.

/** `sys.get_int_max_str_digits()`: longer strings make `int()` raise ValueError. */
export const PY_INT_MAX_STR_DIGITS = 4300;
