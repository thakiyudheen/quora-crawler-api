#!/usr/bin/env bash

# Load utility scripts
scrip_dir=$(dirname $0)
source $scrip_dir/../../../../_deployment/functions.sh

# This variables will let the build pipeline know if it should deploy the resources to a given environment
deploy_to_prod=true
deploy_to_dev=false
deploy_feature_branch=false

setup_default_env_variables

# Validate whether we need to deploy or not based on the flags set in the variables.sh file
validate_deployment_flags

# Variables used by cloud function and cloud schedule
folder_name=$(pwd | sed 's#.*/##')

region="europe-west1"
labels="env=$DEPLOYMENT_ENV,branch=$BRANCH_NAME_WITHOUT_PREFIX,created-by=pipeline"

###################################
###### CLOUD FUNCTION SECTION #####
###################################

cloud_function_name="$RESOURCE_NAME_PREFIX-$folder_name"
cloud_function_env_vars="NODE_ENV=production,LOGS_ENABLED=true,LOGS_LEVEL=debug,HEADLESS=true,DRY_RUN=false,QUORA_SESSION_PATH=/tmp/quora_cookies.json,QUORA_SHEET_WEBHOOK=https://script.google.com/macros/s/AKfycbyDARZh6TwGxR30drELKYkx6cq8ulFgr_EyOFXN_cnwc7u5mygBI6Jo0anRWKajNu7wwg/exec,QUORA_EMAIL=thakkeeyudheen@jobbatical.com"
cloud_function_secrets="QUORA_PASSWORD=QUORA_PASSWORD:1"

# Replace --no-allow-unauthenticated with --allow-unauthenticated if you want to make this cloud function accessible from outside
deploy_cloud_function $cloud_function_name \
    --gen2 \
    --source . \
    --trigger-http \
    --allow-unauthenticated \
    --entry-point "main" \
    --runtime "nodejs24" \
    --memory "2GiB" \
    --timeout "3600s" \
    --service-account "cloud-functions@$GCLOUD_PROJECT.iam.gserviceaccount.com" \
    --vpc-connector "projects/$GCLOUD_PROJECT/locations/$region/connectors/$DEPLOYMENT_ENV-cf-europe-west1" \
    --region "$region" \
    --set-env-vars "$cloud_function_env_vars" \
    --set-secrets "$cloud_function_secrets" \
    --update-labels "$labels"

#######################################
###### END CLOUD FUNCTION SECTION #####
#######################################
