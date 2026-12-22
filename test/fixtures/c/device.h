#ifndef DEVICE_H
#define DEVICE_H
#include <stdint.h>

#define PERIPH_BASE   0x40000000u
#define TIMER_CNT     (*(volatile uint32_t *)0x40000010u)
#define UART_DR       (*(volatile uint8_t *)(PERIPH_BASE + 0x04))

typedef struct {
    volatile uint32_t ODR;
    volatile uint32_t IDR;
} GPIO_TypeDef;

#define GPIOA ((GPIO_TypeDef *)0x40020000u)
#define LED_ON() (GPIOA->ODR |= 1u)

typedef void (*cmd_fn_t)(uint8_t arg);

typedef struct {
    uint16_t raw;
    uint16_t filtered;
    uint8_t  status;
} sensor_t;

typedef struct {
    uint8_t  id;
    cmd_fn_t handler;
} command_t;

typedef enum { ST_IDLE, ST_RUN, ST_ERROR } state_t;

extern volatile uint32_t g_tick;
extern sensor_t g_sensor;
extern state_t g_state;

void sensor_init(void);
void sensor_read(sensor_t *out);
void sensor_task(void *arg);
void cmd_dispatch(uint8_t id, uint8_t arg);
void motor_set(uint8_t duty);
void set_value(uint16_t **slot, uint16_t *value);
#endif
