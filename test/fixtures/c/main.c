#include "device.h"
#include "FreeRTOS.h"

volatile uint32_t g_tick;
state_t g_state = ST_IDLE;
uint8_t g_rx_flag;          /* volatile を付け忘れた共有フラグ */
static uint8_t s_buf[16];

static void reset(void)
{
    g_tick = 0;
}

__interrupt void TIM2_IRQHandler(void)
{
    g_tick++;
    g_rx_flag = 1;
}

ISR(USART1_vect)
{
    s_buf[0] = UART_DR;
}

static void comm_task(void *arg)
{
    for (;;) {
        if (g_rx_flag) {
            g_rx_flag = 0;
            cmd_dispatch(s_buf[0], s_buf[1]);
        }
        vTaskDelay(10);
    }
}

void state_step(void)
{
    switch (g_state) {
    case ST_IDLE:
        if (g_tick > 100) g_state = ST_RUN;
        break;
    case ST_RUN:
        motor_set(50);
        if (g_sensor.status) {
            g_state = ST_ERROR;
        }
        break;
    case ST_ERROR:
        motor_set(0);
        g_state = ST_IDLE;
        break;
    default:
        break;
    }
}

int main(void)
{
    reset();
    sensor_init();
    xTaskCreate(sensor_task, "sensor", 256, NULL, 2, NULL);
    xTaskCreate(comm_task, "comm", 256, NULL, 1, NULL);
    while (1) {
        state_step();
        LED_ON();
    }
    return 0;
}
