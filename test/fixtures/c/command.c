#include "device.h"

static uint8_t s_last_cmd;
static void cmd_led(uint8_t arg) { s_last_cmd = arg; LED_ON(); }
static void cmd_motor(uint8_t arg) { motor_set(arg); }
static void cmd_reset(uint8_t arg) { g_state = ST_IDLE; }

static const command_t s_table[] = {
    { 1, cmd_led },
    { 2, cmd_motor },
    { .id = 3, .handler = cmd_reset },
};

static cmd_fn_t s_hook;

void cmd_set_hook(cmd_fn_t fn)
{
    s_hook = fn;
}

void cmd_dispatch(uint8_t id, uint8_t arg)
{
    for (int i = 0; i < 3; i++) {
        if (s_table[i].id == id && s_table[i].handler) {
            s_table[i].handler(arg);
            return;
        }
    }
    if (s_hook) s_hook(arg);
}
