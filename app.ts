import Homey from 'homey';

const philipsair = require('./drivers/philipsair');
import { AirDevice } from './drivers/air';

// sleep time expects milliseconds
function sleep(time: number) {
  return new Promise((resolve) => setTimeout(resolve, time));
}


class MyApp extends Homey.App {

  private getAirQualityDevice(capability: string): AirDevice | undefined {
    // Legacy score cards have no device argument. Keep them usable without editing saved Flows.
    for (const driverId of ['device', 'device2', 'deviceCoap', 'deviceCoap2']) {
      const devices = this.homey.drivers.getDriver(driverId).getDevices();
      const device = devices.find(device => device.hasCapability(capability));
      if (device) return device as AirDevice;
    }
  }

  private registerStatusFlowListeners() {
    this.homey.flow.getDeviceTriggerCard('filter_replace_clean').registerRunListener(async (args, state) => {
      return args.which === state.which;
    });
    this.homey.flow.getConditionCard('score_iaql').registerRunListener(async (args) => {
      const device = args.device || this.getAirQualityDevice('measure_iaql');
      return !!device && device.conditionScoreIaqlToString(device.getCapabilityValue('measure_iaql')) === args.argument_main;
    });
    this.homey.flow.getConditionCard('score_pm25').registerRunListener(async (args) => {
      const device = args.device || this.getAirQualityDevice('measure_pm25');
      return !!device && device.conditionScorePm25lToString(device.getCapabilityValue('measure_pm25')) === args.argument_main;
    });
    this.homey.flow.getConditionCard('on_off').registerRunListener(async (args) => {
      return Number(args.device.getCapabilityValue('onoff')) === Number(args.argument_main);
    });
  }

  async onInit() {
    this.log('philipsair is running...');
    this.registerStatusFlowListeners();
    const coapDevices = ['deviceCoap', 'deviceCoap2']
    const coapHeaterDevices = ['deviceHeaterCoap', 'deviceHumidifierCoap']
    const newCoapDevices = ['AC4236/10', 'AC2958/10', 'AC2939/10', 'AC3858/10', 'AC3033/10', 'AC3033/14', 'AC3036/10', 'AC3039/10','AC3039/14', 'AC3059/10', 'AC4236/14']
    const newCoapDevices2 = [ 'AC1715/11', 'AC1715/10']
    const newCoapDevices3 = ['AC3737/10', 'AMF765/10', 'AC3421/13', 'AMF870/15','AMF870/35', 'AC4221/11', 'AC4220/12', 'AC3220/10', 'AC0950/10', 'AC3210/12','AC0951/13','HU1509/00','HU1510/03','HU5710/00','AC3420/10','AC3221/13','AC0850/11','HU4209/00']


    let purifierModeAction = this.homey.flow.getActionCard('purifier_mode');
    purifierModeAction.registerRunListener(async (args, state) => {
      if (coapDevices.includes(args.device.constructor.name)) {
        await args.device.setStateCoap("mode", args.mode, args.device.getSettings());
      } else {
        let values = { "mode": args.mode }
        args.device.setState(JSON.stringify(values), args.device.getSettings());
      }
      return Promise.resolve(true);
    })

    let childlockAction = this.homey.flow.getActionCard('child_lock');
    childlockAction.registerRunListener(async (args, state) => {
      if (coapDevices.includes(args.device.constructor.name)) {
        let model = args.device.getCapabilityValue('product')
        if (newCoapDevices3.includes(model)) {
          let values;
          if (args.mode == true) {
            values = 1;
          } else {
            values = 0;
          }
          await args.device.setStateCoap("D03103", values, args.device.getSettings());
        } else {
          await args.device.setStateCoap("cl", args.mode, args.device.getSettings());
        }
      } else {
        let values = { "cl": args.mode }
        args.device.setState(JSON.stringify(values), args.device.getSettings());
      }
      return Promise.resolve(true);
    })

    let beepAction = this.homey.flow.getActionCard('beep');
    beepAction.registerRunListener(async (args, state) => {
      let values;
      if (args.mode == true) {
        values = 100;
      } else {
        values = 0;
      }
      await args.device.setStateCoap("D03130", values, args.device.getSettings());
      return Promise.resolve(true);
    })

    let tempAction = this.homey.flow.getActionCard('target_temperature');
    tempAction.registerRunListener(async (args, state) => {
      await args.device.setStateCoap("D0310A", 3, args.device.getSettings());
      await args.device.setStateCoap("D0310E", args.value, args.device.getSettings());
      return Promise.resolve(true);
    })

    // this.registerCapabilityListener('child_lock', async (value) => {
    //   let model = this.getCapabilityValue('product')      
    //   const newCoapDevices2 = ['AC3737/10','AMF765/10','AC3421/13']       
    //   if (newCoapDevices2.includes(model)) {
    //     let values;
    //     if (value == true) {
    //       values = 1;
    //     } else {
    //       values = 0;
    //     }
    //     await this.setStateCoap("D03103", values, this.getSettings());
    //   }  else {  
    //     await this.setStateCoap("cl", value, this.getSettings());
    //   }
    //   return value;
    // });


    let heaterModeAction = this.homey.flow.getActionCard('heater_mode');
    heaterModeAction.registerRunListener(async (args, state) => {
      if (args.mode == "AUTO") {
        await args.device.setStateCoap("D0310A", 3, args.device.getSettings());
        await args.device.setStateCoap("D0310C", 0, args.device.getSettings());
        await args.device.setCapabilityValue('measure_power', 1900);      
      }
      if (args.mode == "HIGH") {
        await args.device.setStateCoap("D0310A", 3, args.device.getSettings());
        await args.device.setStateCoap("D0310C", 65, args.device.getSettings());
        await args.device.setCapabilityValue('measure_power', 1900);      
      }
      if (args.mode == "MEDIUM") {
        await  await args.device.setStateCoap("D0310A", 3,  args.device.getSettings());
        await  await args.device.setStateCoap("D0310C", 67,  args.device.getSettings());
        await  args.device.setCapabilityValue('measure_power', 1525);             
      }       
      if (args.mode == "LOW") {
        await args.device.setStateCoap("D0310A", 3, args.device.getSettings());
        await args.device.setStateCoap("D0310C", 66, args.device.getSettings());
        await args.device.setCapabilityValue('measure_power', 1025);      
      }
      if (args.mode == "VENTILATION") {
        await args.device.setStateCoap("D0310A", 1, args.device.getSettings());
        await args.device.setStateCoap("D0310C", -127, args.device.getSettings());
        await args.device.setCapabilityValue('measure_power', 9);      
      }

      return Promise.resolve(true);
    });

    let heaterSpeedAction = this.homey.flow.getActionCard('heater_speed');
    heaterSpeedAction.registerRunListener(async (args, state) => {
      if (args.mode == "HIGH") {
        await args.device.setStateCoap("D0310A", 3, args.device.getSettings());
        await args.device.setStateCoap("D0310C", 65, args.device.getSettings());
      }
      if (args.mode == "MEDIUM") {
        await  await args.device.setStateCoap("D0310A", 3,  args.device.getSettings());
        await  await args.device.setStateCoap("D0310C", 67,  args.device.getSettings());
      }         
      if (args.mode == "LOW") {
        await args.device.setStateCoap("D0310A", 3, args.device.getSettings());
        await args.device.setStateCoap("D0310C", 66, args.device.getSettings());
      }
      return Promise.resolve(true);
    });


    let humidifierModeAction = this.homey.flow.getActionCard('humidifier_mode');
    humidifierModeAction.registerRunListener(async (args, state) => {
      await args.device.setHumidifierMode(args.mode);
      await args.device.setCapabilityValue('humidifier_mode', args.mode);
      return Promise.resolve(true);
    });

    let targetHumidityAction = this.homey.flow.getActionCard('target_humidity');
    targetHumidityAction.registerRunListener(async (args, state) => {
      await args.device.setTargetHumidity(Number(args.humidity));
      await args.device.setCapabilityValue('target_humidity', args.humidity);
      return Promise.resolve(true);
    });

    let fanSpeedAction = this.homey.flow.getActionCard('fan_speed');
    fanSpeedAction.registerRunListener(async (args, state) => {
      this.log('---');
      this.log(args.device.constructor.name);
      this.log(args.device.getCapabilityValue('product'));
      this.log('---');
      let model = args.device.getCapabilityValue('product')


      if (newCoapDevices2.includes(model)) {
        if (args.mode == "AUTO") {
          await args.device.setStateCoap("D03-12", 'Auto General', args.device.getSettings());
        }
        if (args.mode == "t") {
          await args.device.setStateCoap("D03-12", 'Turbo', args.device.getSettings());
        }
        if (args.mode == "s") {
          await args.device.setStateCoap("D03-12", 'Sleep', args.device.getSettings());
        }
      } else if (newCoapDevices3.includes(model)) {
        if (args.mode == "1") {
          await args.device.setStateCoap("D0310C", 1, args.device.getSettings());
        }
        if (args.mode == "2") {
          await args.device.setStateCoap("D0310C", 2, args.device.getSettings());
        }
        if (args.mode == "s") {
          await args.device.setStateCoap("D0310C", 17, args.device.getSettings());
        }
        if (args.mode == "AUTO") {
          await args.device.setStateCoap("D0310C", 0, args.device.getSettings());
        }
        if (args.mode == "t") {
          await args.device.setStateCoap("D0310C", 18, args.device.getSettings());
        }
        if (args.mode == "17") {
          await args.device.setStateCoap("D0310C", 17, args.device.getSettings());
        }
        if (args.mode == "19") {
          await args.device.setStateCoap("D0310C", 19, args.device.getSettings());
        }
        if (args.mode == "65") {
          await args.device.setStateCoap("D0310C", 65, args.device.getSettings());
        }        
      } else if (coapDevices.includes(args.device.constructor.name)) {
        if (args.mode == "AUTO") {
          // auto
          if (newCoapDevices.includes(model)) {
            await args.device.setStateCoap("mode", "AG", args.device.getSettings());
          } else {
            await args.device.setStateCoap("mode", "P", args.device.getSettings());
          }
        } else {
          if (args.mode == "s" || args.mode == "t" || args.mode == "as") {
            // turbo / sleep
            if (newCoapDevices.includes(model)) {
              await args.device.setStateCoap("mode", args.mode.toUpperCase(), args.device.getSettings());
              await args.device.setStateCoap("om", args.mode, args.device.getSettings());
            } else {
              await args.device.setStateCoap("mode", "M", args.device.getSettings());
              await args.device.setStateCoap("om", args.mode, args.device.getSettings());
            }
          } else {
            await args.device.setStateCoap("mode", "M", args.device.getSettings());
            await args.device.setStateCoap("om", args.mode, args.device.getSettings());
          }
        }
      } else {
        let values = { "mode": "M" };
        args.device.setState(JSON.stringify(values), args.device.getSettings());
        sleep(2000).then(() => {
          let values = { "om": args.mode }
          args.device.setState(JSON.stringify(values), args.device.getSettings());
        });
      }
      return Promise.resolve(true);
    })

    let lightIntensityAction = this.homey.flow.getActionCard('light_intensity');
    lightIntensityAction.registerRunListener(async (args, state) => {
      this.log('---');
      this.log(args.device.constructor.name);
      this.log('---');

      let model = args.device.getCapabilityValue('product')
      if (newCoapDevices3.includes(model) || coapHeaterDevices.includes(args.device.constructor.name)) {
        let values2
        if (args.mode == "0") {
          values2 = 0;   // off
        } else {
          values2 = 100; // on
        }
        await args.device.setStateCoap("D03105", values2, args.device.getSettings());
      } else if (coapDevices.includes(args.device.constructor.name)) {
        await args.device.setStateCoap("aqil", parseInt(args.mode), args.device.getSettings());
      } else {
        let values = { "aqil": 50 };
        args.device.setState(JSON.stringify(values), args.device.getSettings());
        sleep(2000).then(() => {
          let values = { "aqil": parseInt(args.mode) };
          args.device.setState(JSON.stringify(values), args.device.getSettings());
        });
      }
      return Promise.resolve(true);
    })

    let onAction = this.homey.flow.getActionCard('on');
    onAction.registerRunListener(async (args, state) => {
      let model = args.device.getCapabilityValue('product')
      if (newCoapDevices2.includes(model)) {
        await args.device.setStateCoap("D03-02", "ON", args.device.getSettings());
      } else if (newCoapDevices3.includes(model) || coapHeaterDevices.includes(args.device.constructor.name)) {
        await args.device.setStateCoap("D03102", 1, args.device.getSettings());
        if (coapHeaterDevices.includes(args.device.constructor.name)) {
            const tokens = {
              'onoff': true
            };
            this.homey.flow.getDeviceTriggerCard('onoff').trigger( args.device, tokens);            
        }  
      } else if (coapDevices.includes(args.device.constructor.name)) {
        await args.device.setStateCoap("pwr", "1", args.device.getSettings());
      } else {
        let values = { "pwr": "1" }
        args.device.setState(JSON.stringify(values), args.device.getSettings());
      }
      return Promise.resolve(true);
    })

    let offAction = this.homey.flow.getActionCard('off');
    offAction.registerRunListener(async (args, state) => {
      let model = args.device.getCapabilityValue('product')
      if (newCoapDevices2.includes(model)) {
        await args.device.setStateCoap("D03-02", "OFF", args.device.getSettings());
      } else if (newCoapDevices3.includes(model) || coapHeaterDevices.includes(args.device.constructor.name)) {
        await args.device.setStateCoap("D03102", 0, args.device.getSettings());
        if (coapHeaterDevices.includes(args.device.constructor.name)) {
            if (args.device.hasCapability('measure_power')) {
              args.device.setCapabilityValue('measure_power', 1);
            }
            const tokens = {
              'onoff': false
            };
            this.homey.flow.getDeviceTriggerCard('onoff').trigger( args.device, tokens);            
        }  

      } else if (coapDevices.includes(args.device.constructor.name)) {
        await args.device.setStateCoap("pwr", "0", args.device.getSettings());
      } else {
        let values = { "pwr": "0" }
        args.device.setState(JSON.stringify(values), args.device.getSettings());
      }
      return Promise.resolve(true);
    })

    let funcModeOnAction = this.homey.flow.getActionCard('func_mode_on');
    funcModeOnAction.registerRunListener(async (args, state) => {
      if (coapDevices.includes(args.device.constructor.name)) {
        await args.device.setStateCoap("func", "PH", args.device.getSettings());
      } else {
        let values = { "func": "PH" }
        args.device.setState(JSON.stringify(values), args.device.getSettings());
      }
      return Promise.resolve(true);
    })

    let funcModeOffAction = this.homey.flow.getActionCard('func_mode_off');
    funcModeOffAction.registerRunListener(async (args, state) => {
      if (coapDevices.includes(args.device.constructor.name)) {
        await args.device.setStateCoap("func", "P", args.device.getSettings());
      } else {
        let values = { "func": "P" }
        args.device.setState(JSON.stringify(values), args.device.getSettings());
      }
      return Promise.resolve(true);
    })
  }
}

module.exports = MyApp;