from .db import Database
from app import db


class UserService:
    def __init__(self, database: Database):
        self.database = database

    def load(self, user_id):
        return self.database.fetch_user(user_id)


def make_service():
    return UserService(db.Database())
