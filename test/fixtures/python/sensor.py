class Base:
    def calibrate(self):
        return 0


class Sensor(Base):
    def __init__(self, name: str):
        self.name = name
        self.offset = 0

    def read(self) -> int:
        self.offset = self.calibrate()
        return self.offset + 1


def read_all():
    return [Sensor("x").read()]
