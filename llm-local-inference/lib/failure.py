"""The one shape an llm-local-inference entry point uses to stop on an error
(docs/d225): an exception carrying the exit code the CLI contract names,
thrown up to the top-level handler, which logs it once and sets the status.
"""


class Failure(Exception):
    """A failure carrying a process exit code and structured log fields."""

    def __init__(self, message, exit_code, fields=None):
        super().__init__(message)
        self.exit_code = exit_code
        self.fields = {} if fields is None else fields


def failure(message, exit_code, fields=None):
    """Construct one exit-code-carrying failure (docs/d225)."""
    return Failure(message, exit_code, fields)


def exit_code_of(error):
    """The exit code a value carries, or None for an unexpected throw."""
    return error.exit_code if isinstance(error, Failure) else None
