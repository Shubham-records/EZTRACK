from pydantic import BaseModel, model_validator, BeforeValidator
from typing import Any, Annotated
import uuid

# Automatically convert UUID objects to strings during validation
UUIDStr = Annotated[str, BeforeValidator(lambda v: str(v) if isinstance(v, uuid.UUID) else v)]

class AppBaseModel(BaseModel):
    @model_validator(mode='before')
    @classmethod
    def empty_strings_to_none(cls, data: Any) -> Any:
        if isinstance(data, dict):
            for k, v in data.items():
                if v == "":
                    # Convert empty strings to None universally
                    data[k] = None
        return data

