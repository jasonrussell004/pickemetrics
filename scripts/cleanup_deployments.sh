#!/usr/bin/bash

clasp deployments | grep '^-' | grep -v ' @HEAD\| - master' | awk '{print $2}' | xargs -I {} echo clasp undeploy {}
clasp deployments | grep '^-' | grep -v ' @HEAD\| - master' | awk '{print $2}' | xargs -I {} clasp undeploy {}
