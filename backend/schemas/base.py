from pydantic import BaseModel, model_validator
from typing import Any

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
