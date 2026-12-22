import threading
from sensor import Sensor, read_all

COUNT = 0
RESULTS = []


class Controller:
    def __init__(self):
        self.sensor = Sensor("a")
        self.state = "idle"

    def step(self):
        global COUNT
        COUNT += 1
        value = self.sensor.read()
        if self.state == "idle":
            self.state = "run"
        elif self.state == "run" and value > 10:
            self.state = "idle"
        RESULTS.append(value)
        self.report(value)

    def report(self, value):
        print(value, COUNT)


def main():
    c = Controller()
    for i in range(3):
        c.step()
    t = threading.Thread(target=read_all)
    t.start()


if __name__ == "__main__":
    main()
