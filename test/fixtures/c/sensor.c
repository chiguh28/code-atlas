#include "device.h"

sensor_t g_sensor;
static uint16_t s_history[8];
static uint16_t *s_latest;

static void reset(void)
{
    g_sensor.raw = 0;
    g_sensor.status = 0;
}

void set_value(uint16_t **slot, uint16_t *value)
{
    *slot = value;
}

void sensor_init(void)
{
    reset();
    set_value(&s_latest, &g_sensor.raw);
    TIMER_CNT = 0;
    GPIOA->ODR = 0;
}

void sensor_read(sensor_t *out)
{
    uint16_t *p = &out->raw;
    *p = (uint16_t)TIMER_CNT;
    out->filtered = (out->filtered + *s_latest) / 2;
    s_history[g_tick & 7] = out->filtered;
}

void sensor_task(void *arg)
{
    for (;;) {
        sensor_read(&g_sensor);
        vTaskDelay(5);
    }
}
